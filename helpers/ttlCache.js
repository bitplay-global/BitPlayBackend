/**
 * Tiny in-memory cache for read-mostly settings the app fetches on every
 * launch (update policy, ad unit ids, plans, FAQs). Each request otherwise
 * paid a ~65 ms round trip to MongoDB Atlas for data that changes a few times
 * a month. Entries expire after `ttlMs`; admin writes call clear() so changes
 * show at once. One process (pm2 fork mode), so no cross-process staleness.
 */
const store = new Map();

export async function cached(key, ttlMs, load) {
  const hit = store.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await load();
  store.set(key, { value, expires: Date.now() + ttlMs });
  return value;
}

/** Drop entries whose key starts with `prefix` (all entries when omitted). */
export function clear(prefix = "") {
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
}
