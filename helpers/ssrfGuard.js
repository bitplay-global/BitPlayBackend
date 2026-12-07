/**
 * Fetching admin-supplied URLs without letting them reach inside our network.
 *
 * Used by the Bit Runner billboard "Fetch preview" (and to copy the chosen
 * image to our own uploads). An admin types a brand's website URL; the server
 * fetches it. Without a guard that URL could be http://127.0.0.1:27017,
 * http://169.254.169.254/ (cloud metadata) or a hostname that resolves to one.
 *
 * Rules:
 *   - http/https only, default ports only, no user:password@ in the URL
 *   - every address a hostname resolves to must be public (v4 and v6;
 *     loopback, private, CGNAT, link-local, metadata, multicast, reserved,
 *     and v6 forms that embed a v4 address are all refused)
 *   - the check runs inside the socket's DNS lookup, so the address that is
 *     checked is the one that is connected to (no DNS-rebinding gap)
 *   - redirects are followed by hand, at most 3, each one re-checked
 *   - 5 s total timeout, body capped (default 1 MB)
 */
import dns from 'dns';
import net from 'net';
import http from 'http';
import https from 'https';
import fetch from 'node-fetch';

export class UnsafeUrlError extends Error {
  constructor(message) { super(message); this.code = 'UNSAFE_URL'; }
}

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function v4ToInt(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function v4Blocked(ip) {
  const n = v4ToInt(ip);
  if (n === null) return true;
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
  });
}

/** IPv6 text -> 8 numbers (16-bit), or null. Handles "::" and a trailing v4. */
function parseV6(ip) {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(':');
  if (lastColon === -1) return null;
  const last = s.slice(lastColon + 1);
  if (last.includes('.')) { // trailing dotted v4, e.g. ::ffff:127.0.0.1
    const n = v4ToInt(last);
    if (n === null) return null;
    s = s.slice(0, lastColon + 1) + (n >>> 16).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = h => (h === '' ? [] : h.split(':'));
  const head = part(halves[0]);
  const back = halves.length === 2 ? part(halves[1]) : [];
  let words;
  if (halves.length === 2) {
    const fill = 8 - head.length - back.length;
    if (fill < 1) return null;
    words = [...head, ...Array(fill).fill('0'), ...back];
  } else {
    words = head;
  }
  if (words.length !== 8) return null;
  const nums = words.map(w => (/^[0-9a-f]{1,4}$/.test(w) ? parseInt(w, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

const v4FromWords = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function v6Blocked(ip) {
  const w = parseV6(ip);
  if (!w) return true;
  const allZero = (from, to) => w.slice(from, to).every(x => x === 0);
  if (allZero(0, 8)) return true; // ::
  if (allZero(0, 7) && w[7] === 1) return true; // ::1
  if (allZero(0, 5) && w[5] === 0xffff) return v4Blocked(v4FromWords(w[6], w[7])); // ::ffff:a.b.c.d
  if (allZero(0, 6)) return true; // ::a.b.c.d (deprecated v4-compatible)
  if (w[0] === 0x64 && w[1] === 0xff9b) return true; // NAT64 64:ff9b::/96 and /48
  if (w[0] === 0x2002) return v4Blocked(v4FromWords(w[1], w[2])); // 6to4
  if (w[0] === 0x2001 && w[1] === 0) return true; // Teredo
  if (w[0] === 0x2001 && w[1] === 0x0db8) return true; // documentation
  if (w[0] === 0x0100 && allZero(1, 4)) return true; // discard 100::/64
  if ((w[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7 (incl. fd00:ec2::254)
  if ((w[0] & 0xffc0) === 0xfe80) return true; // link-local
  if ((w[0] & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
  if ((w[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True for any address a server-side fetch must never connect to. */
export function isPrivateAddress(ip) {
  const kind = net.isIP(String(ip || ''));
  if (kind === 4) return v4Blocked(ip);
  if (kind === 6) return v6Blocked(ip);
  return true; // not an IP at all: refuse
}

/**
 * Static checks on a URL (scheme, credentials, port, IP literal). Hostnames
 * are checked at connect time by guardedLookup. Returns the parsed URL.
 */
export function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new UnsafeUrlError('Not a valid URL.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UnsafeUrlError('Only http and https URLs are allowed.');
  if (u.username || u.password) throw new UnsafeUrlError('URLs with credentials are not allowed.');
  if (u.port && !['80', '443'].includes(u.port)) throw new UnsafeUrlError('Only the default web ports are allowed.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new UnsafeUrlError('URL has no host.');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new UnsafeUrlError('That address is not allowed.');
  } else if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) {
    throw new UnsafeUrlError('That host is not allowed.');
  }
  return u;
}

/**
 * A dns.lookup replacement that refuses private results. `resolver` is
 * injectable for tests; production uses dns.lookup.
 */
export function makeGuardedLookup(resolver = dns.lookup) {
  return function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
    resolver(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
      if (!list.length) return callback(new UnsafeUrlError('Host did not resolve.'));
      const bad = list.find(a => isPrivateAddress(a.address));
      if (bad) return callback(new UnsafeUrlError(`Host resolves to a non-public address (${bad.address}).`));
      if (opts.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

const guardedLookup = makeGuardedLookup();
const httpAgent = new http.Agent({ lookup: guardedLookup, keepAlive: false });
const httpsAgent = new https.Agent({ lookup: guardedLookup, keepAlive: false });

/**
 * GET a public URL. Returns { finalUrl, status, contentType, body:Buffer, truncated }.
 * `truncate: true` keeps the first maxBytes instead of failing (fine for HTML,
 * where the <head> comes first); images must fit or the fetch fails.
 */
export async function safeFetch(rawUrl, { maxBytes = 1024 * 1024, timeoutMs = 5000, maxRedirects = 3, truncate = false, accept = '*/*' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = checkUrl(rawUrl);
    for (let hop = 0; ; hop++) {
      const res = await fetch(url.href, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        agent: u => (u.protocol === 'https:' ? httpsAgent : httpAgent),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BitPlayPreview/1.0)', Accept: accept },
        compress: true,
        size: 0,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (hop >= maxRedirects) throw new UnsafeUrlError('Too many redirects.');
        res.body?.resume?.();
        url = checkUrl(new URL(res.headers.get('location'), url).href);
        continue;
      }
      const declared = Number(res.headers.get('content-length'));
      if (!truncate && Number.isFinite(declared) && declared > maxBytes) throw new UnsafeUrlError('Response is too large.');
      const chunks = [];
      let total = 0;
      let truncated = false;
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > maxBytes) {
          if (!truncate) throw new UnsafeUrlError('Response is too large.');
          chunks.push(chunk.subarray(0, chunk.length - (total - maxBytes)));
          truncated = true;
          break;
        }
        chunks.push(chunk);
      }
      if (truncated) controller.abort();
      return {
        finalUrl: url.href,
        status: res.status,
        contentType: String(res.headers.get('content-type') || '').toLowerCase(),
        body: Buffer.concat(chunks),
        truncated,
      };
    }
  } catch (err) {
    if (err.name === 'AbortError') throw new UnsafeUrlError('The site took too long to respond.');
    if (err instanceof UnsafeUrlError) throw err;
    // node-fetch wraps errors from our lookup: "request to ... failed, reason: Host resolves to ..."
    const reason = String(err.message || '').replace(/^.*reason:\s*/, '');
    if (/non-public address|did not resolve/.test(reason)) throw new UnsafeUrlError(reason);
    throw new UnsafeUrlError(`Could not fetch the page (${err.code || reason}).`);
  } finally {
    clearTimeout(timer);
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16) || 32);
    if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10) || 32);
    return ENTITIES[k] ?? m;
  });
}

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? m[5] ?? '').trim();
  }
  return out;
}

function absolute(href, base) {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

/**
 * Open Graph and icon metadata from an HTML page (no DOM, regex only).
 * Returns { title, siteName, image, icons:[{href, rel, sizes}], logo }.
 */
export function parsePageMeta(html, baseUrl) {
  const src = String(html || '').slice(0, 1024 * 1024);
  const meta = {};
  for (const m of src.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const key = (a.property || a.name || '').toLowerCase();
    if (key && a.content && !(key in meta)) meta[key] = a.content;
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  const icons = [];
  for (const m of src.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const rel = (a.rel || '').toLowerCase();
    if (!/\bicon\b|apple-touch-icon/.test(rel)) continue;
    const href = absolute(a.href, baseUrl);
    if (href) icons.push({ href, rel, sizes: a.sizes || '' });
  }
  const size = i => parseInt(i.sizes, 10) || (i.rel.includes('apple-touch-icon') ? 180 : 16);
  const rasterFirst = i => (/\.(svg|ico)(\?|$)/i.test(i.href) ? 0 : 1);
  const best = [...icons].sort((a, b) => rasterFirst(b) - rasterFirst(a) || size(b) - size(a))[0];
  const clean = s => (s ? decodeEntities(s).replace(/\s+/g, ' ').trim().slice(0, 200) : '');
  return {
    title: clean(meta['og:title'] || meta['twitter:title'] || (titleTag && titleTag[1])),
    siteName: clean(meta['og:site_name'] || meta['application-name']),
    image: absolute(meta['og:image:secure_url'] || meta['og:image'] || meta['og:image:url'] || meta['twitter:image'], baseUrl),
    icons: icons.slice(0, 10),
    logo: best ? best.href : absolute('/favicon.ico', baseUrl),
  };
}

/** 'png' | 'jpg' | 'webp' from magic bytes, or null. */
export function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}
