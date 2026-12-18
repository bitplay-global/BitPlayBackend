/**
 * Collapses repeated slashes in the request path ("/api/help//create" ->
 * "/api/help/create") before any route or guard sees it.
 *
 * Express's nested routers match "//create" as "/create", but the login check
 * (appUserAuth URL patterns) and the rate limits compare the path as written.
 * A doubled slash therefore reached the handler while skipping both. Seen in
 * the 17-18 Dec 2026 scan. The query string is left untouched.
 */
export function collapseSlashes(req, res, next) {
  const q = req.url.indexOf("?");
  const path = q === -1 ? req.url : req.url.slice(0, q);
  if (path.includes("//")) req.url = path.replace(/\/{2,}/g, "/") + (q === -1 ? "" : req.url.slice(q));
  next();
}
