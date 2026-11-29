// state/lang for the guest pages (vite.join.config.ts and the others swap it in): a page is one
// file the host's engine serves, so instead of every locale (megabytes) it carries only the
// strings its own components use, picked at build time from src/i18n/locales. The friend's
// browser language chooses (or the app's saved choice, on a device that has it).
// The /join page carries English only and fetches its language's file (langPreload.ts) before it
// draws (`langReady`); the others carry every language.

import packed from "virtual:join-strings";
import { pageLangFor, pageLangTexts } from "./langPreload";
import { unpack } from "./unpackStrings";

type Vars = Record<string, string | number>;

const RTL = new Set(["ar", "fa"]);

const lang = pageLangFor(packed.c ?? Object.keys(packed.l));
if (typeof document !== "undefined") {
  document.documentElement.lang = lang;
  document.documentElement.dir = RTL.has(lang) ? "rtl" : "ltr";
}
const en = unpack(packed, "en");
let dict = lang in packed.l ? unpack(packed, lang) : en;

/** The page's language is in: draw after this. At once when the page carries it; else when its
 *  file came (or could not be had: English then). */
export const langReady: Promise<void> =
  lang in packed.l
    ? Promise.resolve()
    : pageLangTexts(lang).then((texts) => {
        if (texts) dict = texts;
      });

const fill = (s: string, vars?: Vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s);

export interface Translator {
  (key: string): string;
  (key: string, fallback: string): string;
  (key: string, vars: Vars | undefined, fallback?: string): string;
}

const tr: Translator = ((key: string, a?: Vars | string, b?: string) => {
  const vars = typeof a === "string" ? undefined : a;
  const fallback = typeof a === "string" ? a : b;
  const raw = dict[key] ?? en[key] ?? fallback ?? key;
  return fill(raw, vars);
}) as Translator;

export function useTr(): Translator {
  return tr;
}

/** lib/trStatic for the page. */
export function trStatic(
  key: string,
  fallback: string,
  vars?: Record<string, string | number>,
): string {
  return fill(dict[key] ?? en[key] ?? fallback, vars);
}
