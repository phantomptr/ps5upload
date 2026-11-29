// A guest page's language and, for a page built with its languages apart (vite.join.config.ts:
// the page carries English, each other language is a small file beside it, lang/<code>.json), the
// fetch of that file. vite.pagePlugins.ts also builds this module into a few lines at the top of
// the page (langPreload.head.ts), so the fetch starts while the rest of the page still downloads:
// the language costs no wait of its own. joinLang.ts picks the same way and takes that fetch.

import { deviceLanguages, pickLanguage } from "../lib/pickLanguage";
import { chosenLang } from "./pageLangChoice";

/** A language's texts that differ from English, by key; null when the file could not be had. */
export type LangTexts = Record<string, string> | null;

/** `?lang=` or a saved choice, else the device's languages (lib/pickLanguage, shared with the app). */
export function pageLangFor(have: string[]): string {
  return chosenLang(have) ?? pickLanguage(deviceLanguages(), have);
}

/** The language file beside the page: `/join` (the engine, under its base path too) and `/join/`
 *  (the website, the built-in hub) both have it at `…/join/lang/<code>.json`. */
export function langFileUrl(code: string, pathname: string): string {
  return `${pathname.replace(/\/(?:index\.html)?$/, "")}/lang/${encodeURIComponent(code)}.json`;
}

/** Only string values: a file from a newer or older build may have other keys, never other types. */
export function readLangTexts(v: unknown): LangTexts {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, t] of Object.entries(v as Record<string, unknown>)) if (typeof t === "string") out[k] = t;
  return out;
}

export function fetchLang(code: string): Promise<LangTexts> {
  try {
    return fetch(langFileUrl(code, location.pathname))
      .then((r) => (r.ok ? r.json() : null))
      .then(readLangTexts, () => null);
  } catch {
    return Promise.resolve(null);
  }
}

interface Preloaded {
  code: string;
  texts: Promise<LangTexts>;
}

const slot = (): { __pageLang?: Preloaded } => globalThis as { __pageLang?: Preloaded };

/** The top of the page: start fetching its language (not English, which the page carries). */
export function preloadPageLang(have: string[]): void {
  const code = pageLangFor(have);
  if (code !== "en") slot().__pageLang = { code, texts: fetchLang(code) };
}

/** `code`'s texts: the fetch the top of the page started, else a new one. Gives up after
 *  `waitMs` (the page then shows English rather than nothing). */
export function pageLangTexts(code: string, waitMs = 8000): Promise<LangTexts> {
  const pre = slot().__pageLang;
  const texts = pre && pre.code === code ? pre.texts : fetchLang(code);
  return Promise.race([texts, new Promise<LangTexts>((r) => setTimeout(() => r(null), waitMs))]);
}
