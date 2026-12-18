/**
 * Text typed by users (support tickets, deletion reasons), reduced to plain text
 * before it is stored, so no page, email or export that shows it later can run it.
 *
 * Angle brackets become the look-alikes ‹ and ›: a message such as "balance < 5"
 * stays readable, but nothing can ever be an HTML tag, including tags nobody has
 * thought to put on a block list. Invisible control and direction-changing
 * characters are dropped.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function plainText(value, { max, multiline = false } = {}) {
  if (typeof value !== "string") return null;
  let s = value.normalize("NFC").replace(/\r\n?/g, "\n").replace(CONTROL, "");
  if (!multiline) s = s.replace(/\s+/g, " ");
  s = s.replace(/</g, "\u2039").replace(/>/g, "\u203A").trim();
  return max && s.length > max ? s.slice(0, max) : s;
}

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_{|}~-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export function cleanEmail(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  return s.length <= 254 && EMAIL.test(s) ? s : null;
}
