/**
 * SSRF guard for admin-supplied URLs (helpers/ssrfGuard.js), plus the page
 * metadata parser and image sniffing. No network beyond a local test server
 * that the guard must refuse to reach.
 * Run: node tests/ssrf-guard.test.mjs
 */
import http from 'http';
import { isPrivateAddress, checkUrl, makeGuardedLookup, safeFetch, parsePageMeta, sniffImageType } from '../helpers/ssrfGuard.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const throws = fn => { try { fn(); return false; } catch (e) { return e.code === 'UNSAFE_URL'; } };
const rejects = async p => { try { await p; return false; } catch (e) { return e.code === 'UNSAFE_URL' ? e.message : false; } };

console.log('private / reserved addresses');
for (const ip of [
  '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
  '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.10',
  '::', '::1', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
  '::ffff:169.254.169.254', '::ffff:10.0.0.1', '64:ff9b::a9fe:a9fe', '2002:7f00:0001::', '2001:db8::1', '::127.0.0.1',
  'not-an-ip', '',
]) check(`blocked ${ip || '(empty)'}`, isPrivateAddress(ip));
for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8']) {
  check(`allowed ${ip}`, !isPrivateAddress(ip));
}

console.log('URL checks');
check('ftp refused', throws(() => checkUrl('ftp://example.com/')));
check('file refused', throws(() => checkUrl('file:///etc/passwd')));
check('javascript refused', throws(() => checkUrl('javascript:alert(1)')));
check('credentials refused', throws(() => checkUrl('http://user:pass@example.com/')));
check('non-default port refused', throws(() => checkUrl('http://example.com:6379/')));
check('loopback literal refused', throws(() => checkUrl('http://127.0.0.1/')));
check('v6 loopback literal refused', throws(() => checkUrl('http://[::1]/')));
check('mapped v6 literal refused', throws(() => checkUrl('http://[::ffff:169.254.169.254]/')));
check('decimal-encoded loopback refused', throws(() => checkUrl('http://2130706433/')));
check('hex-encoded metadata refused', throws(() => checkUrl('http://0xa9fea9fe/')));
check('localhost refused', throws(() => checkUrl('http://localhost/')));
check('*.localhost refused', throws(() => checkUrl('http://api.localhost/')));
check('garbage refused', throws(() => checkUrl('not a url')));
check('public https allowed', checkUrl('https://example.com/page').hostname === 'example.com');
check('explicit :443 allowed', !!checkUrl('https://example.com:443/'));

console.log('connect-time DNS check');
const fakeResolver = map => (host, opts, cb) => {
  const a = map[host];
  if (!a) return cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
  cb(null, a.map(address => ({ address, family: address.includes(':') ? 6 : 4 })));
};
const lookup = makeGuardedLookup(fakeResolver({
  'public.test': ['93.184.216.34'],
  'evil.test': ['10.0.0.5'],
  'mixed.test': ['93.184.216.34', '127.0.0.1'],
  'v6evil.test': ['fd00::1'],
  'meta.test': ['169.254.169.254'],
}));
const run = (host, opts = {}) => new Promise(resolve => lookup(host, opts, (err, addr, fam) => resolve({ err, addr, fam })));
{
  let r = await run('public.test');
  check('public host resolves', !r.err && r.addr === '93.184.216.34' && r.fam === 4, JSON.stringify(r));
  r = await run('public.test', { all: true });
  check('all:true returns the list', !r.err && Array.isArray(r.addr) && r.addr[0].address === '93.184.216.34');
  r = await run('evil.test');
  check('host resolving to 10/8 refused', r.err?.code === 'UNSAFE_URL', String(r.err));
  r = await run('mixed.test');
  check('any private address in the set refuses the host', r.err?.code === 'UNSAFE_URL');
  r = await run('v6evil.test');
  check('host resolving to ULA v6 refused', r.err?.code === 'UNSAFE_URL');
  r = await run('meta.test');
  check('host resolving to metadata IP refused', r.err?.code === 'UNSAFE_URL');
  r = await run('nx.test');
  check('lookup errors pass through', r.err?.code === 'ENOTFOUND');
}

console.log('safeFetch never reaches a local server');
{
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.end('<title>secret</title>'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  check('http://127.0.0.1:<port> refused', !!(await rejects(safeFetch(`http://127.0.0.1:${port}/`))));
  check('http://127.0.0.1/ refused', !!(await rejects(safeFetch('http://127.0.0.1/'))));
  check('http://localhost/ refused', !!(await rejects(safeFetch('http://localhost/'))));
  check('http://[::1]/ refused', !!(await rejects(safeFetch('http://[::1]/'))));
  check('local server was never hit', hits === 0, String(hits));
  srv.close();
}

console.log('page metadata');
{
  const html = `<!doctype html><html><head>
    <title>  Acme &amp; Co — Home </title>
    <meta property="og:title" content="Acme Rockets">
    <meta content="Acme" property="og:site_name">
    <meta property="og:image" content="/img/og.png">
    <link rel="icon" href="/favicon.ico">
    <link rel="apple-touch-icon" sizes="180x180" href="https://cdn.acme.com/apple.png">
    <link rel="stylesheet" href="/x.css">
  </head></html>`;
  const m = parsePageMeta(html, 'https://acme.com/en/');
  check('og:title', m.title === 'Acme Rockets', m.title);
  check('og:site_name (attr order independent)', m.siteName === 'Acme', m.siteName);
  check('og:image made absolute', m.image === 'https://acme.com/img/og.png', m.image);
  check('icons collected (no stylesheet)', m.icons.length === 2, JSON.stringify(m.icons));
  check('raster apple-touch-icon preferred as logo', m.logo === 'https://cdn.acme.com/apple.png', m.logo);
  const m2 = parsePageMeta('<title>Plain &amp; Simple</title><meta property="og:image" content="javascript:alert(1)">', 'https://p.com/');
  check('<title> fallback with entities', m2.title === 'Plain & Simple', m2.title);
  check('non-http og:image dropped', m2.image === null, m2.image);
  check('favicon.ico fallback logo', m2.logo === 'https://p.com/favicon.ico', m2.logo);
}

console.log('image sniffing');
check('png', sniffImageType(Buffer.from('89504e470d0a1a0a0000000d', 'hex')) === 'png');
check('jpg', sniffImageType(Buffer.from('ffd8ffe000104a4649460001', 'hex')) === 'jpg');
check('webp', sniffImageType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])) === 'webp');
check('svg refused', sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')) === null);
check('gif refused', sniffImageType(Buffer.from('GIF89a000000')) === null);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
