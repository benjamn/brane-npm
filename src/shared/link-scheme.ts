/** Schemes that make a link a document of the page that holds it, or code in
 *  it. Message text chooses the URL, so the app draws these as plain text.
 *  React refuses `javascript:` too; this does not depend on it. */
const PAGE_SCHEME = /^(javascript|vbscript|data|blob):/i;

export function isPageScheme(url: string): boolean {
  // A browser drops control characters and spaces around a scheme, and tabs
  // and newlines inside it, before reading it.
  return PAGE_SCHEME.test(url.replace(/[\u0000-\u0020]/g, ""));
}
