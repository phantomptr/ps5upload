// The language a page (join, pad, rooms) was asked to use, apart from joinLang.ts (which carries
// the packed strings) so a page's picker and tests can use it alone.

/** The app's own saved choice, and the website's (its language menu): both live on this origin. */
const KEYS = ["ps5upload.lang", "ps5upload.site.lang"];

/** `?lang=` (a link from the site), then a saved choice; null: the browser's language decides. */
export function chosenLang(have: string[], search: string = typeof location === "undefined" ? "" : location.search): string | null {
  try {
    const q = new URLSearchParams(search).get("lang");
    if (q && have.includes(q)) return q;
  } catch {
    // An odd query: the saved choice.
  }
  for (const k of KEYS) {
    try {
      const saved = localStorage.getItem(k);
      if (saved && have.includes(saved)) return saved;
    } catch {
      // No storage: the browser's language.
    }
  }
  return null;
}

/** The page's language menu: kept for next time (and for the site), then the page reloads in it. */
export function choosePageLang(code: string): void {
  for (const k of KEYS) {
    try {
      localStorage.setItem(k, code);
    } catch {
      // No storage: the address carries it.
    }
  }
  const url = new URL(location.href);
  url.searchParams.set("lang", code);
  location.replace(url.toString());
}
