// state/lang for the /join page (vite.join.config.ts swaps it in): the page is one file the
// host's engine serves, so instead of every locale (megabytes) it carries only the strings its
// own components use, in every language, picked at build time from src/i18n/locales. The
// friend's browser language chooses (or the app's saved choice, on a device that has it).

import packed from "virtual:join-strings";
import { deviceLanguages, pickLanguage } from "../lib/pickLanguage";
import { chosenLang } from "./pageLangChoice";
import { unpack } from "./unpackStrings";

type Vars = Record<string, string | number>;

const RTL = new Set(["ar", "fa"]);

/** `?lang=` or a saved choice, else the browser's languages (lib/pickLanguage, shared with the app). */
function pickLang(): string {
  const have = Object.keys(packed.l);
  return chosenLang(have) ?? pickLanguage(deviceLanguages(), have);
}

const lang = pickLang();
if (typeof document !== "undefined") {
  document.documentElement.lang = lang;
  document.documentElement.dir = RTL.has(lang) ? "rtl" : "ltr";
}
const dict = unpack(packed, lang);
const en = lang === "en" ? dict : unpack(packed, "en");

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
