/**
 * What the engine-served pages' builds share (vite.join.config.ts, vite.pad.config.ts): each is one
 * file the engine embeds, so instead of every locale (megabytes) it carries only the strings its
 * own components use, in every language.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import postcss from "postcss";
import type { Plugin } from "vite";
// @ts-expect-error plain .mjs helper shared with its vitest test, no type declarations
import { splitLangLists } from "./postcss/langLists.mjs";
// @ts-expect-error plain .mjs helper shared with its vitest test, no type declarations
import { addOldWebkitFallbacks } from "./postcss/oldWebkit.mjs";

const SRC = fileURLToPath(new URL("./src/", import.meta.url));
const LOCALES = fileURLToPath(new URL("./src/i18n/locales/", import.meta.url));
const LANG = fileURLToPath(new URL("./src/state/lang.ts", import.meta.url));
const PAGE_LANG = fileURLToPath(new URL("./src/join/joinLang.ts", import.meta.url));
const TR_STATIC = fileURLToPath(new URL("./src/lib/trStatic.ts", import.meta.url));
const TR_STATIC_PAGE = fileURLToPath(new URL("./src/join/trStaticJoin.ts", import.meta.url));
/** The Opus decoder for iOS 14 is 123 KiB: the app carries it, a page does not. */
const OPUS_PLAIN = fileURLToPath(new URL("./src/lib/opusPlainWasm.ts", import.meta.url));
const OPUS_PLAIN_PAGE = fileURLToPath(new URL("./src/join/opusPlainWasm.ts", import.meta.url));
const HEAD_SCRIPT = fileURLToPath(new URL("./src/join/langPreload.head.ts", import.meta.url));
const VIRTUAL = "virtual:join-strings";
const PLACEHOLDER = "__PS5UPLOAD_PAGE_STRINGS__";

/** Every locale file's object literal, evaluated the way scripts/i18n-coverage.mjs does (the
 *  files mix quoting styles, so no regex over their lines). */
export function loadLocales(dir = LOCALES): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".d.ts")) continue;
    const src = readFileSync(path.join(dir, f), "utf8");
    const start = src.match(/^const\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*Translations\s*=\s*/m);
    if (!start || start.index === undefined) throw new Error(`${f}: no 'const <name>: Translations ='`);
    const from = start.index + start[0].length;
    const end = src.slice(from).match(/\n};\s*\n\s*export default/);
    if (!end || end.index === undefined) throw new Error(`${f}: no end of the literal`);
    const literal = src.slice(from, from + end.index + 2);
    out[f.replace(/\.ts$/, "")] = vm.runInNewContext(`(${literal})`, {}) as Record<string, string>;
  }
  return out;
}

/** The page's strings as it carries them (src/join/virtual.d.ts): the keys once, then
 *  each language's texts in that order, `0` where it says what English says (English is the
 *  fallback) or has nothing. The key names are not repeated per language: about a quarter of the
 *  table in 21 languages. */
export function packStrings(
  locales: Record<string, Record<string, unknown>>,
  keys: string[],
): { k: string[]; l: Record<string, (string | 0)[]> } {
  const en = locales.en ?? {};
  const l: Record<string, (string | 0)[]> = {};
  for (const [code, dict] of Object.entries(locales)) {
    l[code] = keys.map((k) => {
      const v = dict[k];
      return typeof v === "string" && (code === "en" || v !== en[k]) ? v : 0;
    });
  }
  return { k: keys, l };
}

/** A page with its languages apart (`pageStrings(page, { split: true })`): what the page carries
 *  (English packed, and `c`, every language it has) and one file per other language, its texts
 *  that differ from English by key (src/join/langPreload.ts reads them). By key, not in the
 *  page's order: a page from an older or newer build still gets the words it shares with the file. */
export function splitStrings(
  locales: Record<string, Record<string, unknown>>,
  keys: string[],
): { page: { k: string[]; l: Record<string, (string | 0)[]>; c: string[] }; files: Record<string, Record<string, string>> } {
  const all = packStrings(locales, keys);
  const files: Record<string, Record<string, string>> = {};
  for (const [code, texts] of Object.entries(all.l)) {
    if (code === "en") continue;
    const out: Record<string, string> = {};
    keys.forEach((k, i) => {
      const t = texts[i];
      if (typeof t === "string") out[k] = t;
    });
    files[code] = out;
  }
  return { page: { k: all.k, l: { en: all.l.en ?? keys.map(() => 0) }, c: Object.keys(all.l).sort() }, files };
}

/** The head script of a page with its languages apart: src/join/langPreload.head.ts built alone
 *  (the same language pick as the page's), the codes it may fetch written in. */
async function headScript(codes: string[]): Promise<string> {
  const { build } = await import("vite");
  const out = await build({
    configFile: false,
    logLevel: "silent",
    publicDir: false,
    define: { __PAGE_LANGS__: JSON.stringify(codes) },
    build: {
      write: false,
      target: "safari14",
      minify: true,
      lib: { entry: HEAD_SCRIPT, formats: ["iife"], name: "pageLangHead" },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]) as Array<{ output: Array<{ type: string; code?: string }> }>;
  const chunk = outputs[0]?.output.find((o) => o.type === "chunk");
  if (!chunk?.code) throw new Error("page strings: the head script did not build");
  return chunk.code.trim().replace(/<\/script/gi, "<\\/script");
}

/** `key` is still a string literal in the built code (quoted any of the three ways). */
export function stillNamed(code: string, key: string): boolean {
  return code.includes(`"${key}"`) || code.includes(`'${key}'`) || code.includes(`\`${key}\``);
}

/** The keys a source file looks up (`tr("key"` / `trStatic("key"`, across lines too). */
export function keysIn(source: string): string[] {
  return [...source.matchAll(/\b(?:tr|trStatic)\(\s*"([\w.]+)"/g)].map((m) => m[1]);
}

/** The built code without the English fallbacks its lookups carry where the page's own English
 *  says the same (`tr("key", vars, "text")` → `tr("key", vars)`; the page's tr reads English
 *  when its language has nothing): each such sentence was in the page twice. Only a key the page
 *  carries, only a plain literal equal to English, and only as the call's last argument. */
export function dropFallbacks(code: string, keys: ReadonlySet<string>, en: Record<string, string>): string {
  return code.replace(
    /(([`"'])([\w.]+)\2(?:,void 0|,\{[^{}()`"']*\})?),([`"'])((?:(?!\4)[^\\$])*)\4\)/g,
    (all, call: string, _q: string, key: string, _q2: string, text: string) =>
      keys.has(key) && en[key] === text ? `${call})` : all,
  );
}

/** The modules a page swaps (see `pageStrings`), for what walks its files without the bundler. */
export const pageModuleSwap = (file: string): string =>
  file === LANG ? PAGE_LANG : file === TR_STATIC ? TR_STATIC_PAGE : file === OPUS_PLAIN ? OPUS_PLAIN_PAGE : file;

/** state/lang and lib/trStatic → the page's own (src/join/joinLang.ts); the strings as a
 *  placeholder, filled after bundling with exactly the keys the bundled modules use.
 *  `split`: the page carries English only; each other language goes in the bundle as
 *  `lang/<code>.json` (`splitStrings`), for the page's build to write beside it, and the page's
 *  head starts fetching its own (src/join/langPreload.head.ts). */
export function pageStrings(page: string, opts: { split?: boolean; dropFallbacks?: boolean } = {}): Plugin {
  let head = "";
  return {
    name: `ps5upload-${page}-strings`,
    enforce: "pre",
    async buildStart() {
      if (opts.split) head = await headScript(Object.keys(loadLocales()).sort());
    },
    // Right after <meta charset> (which must stay in the first 1024 bytes), before the page's
    // own script: it runs as soon as it arrives.
    transformIndexHtml: {
      order: "post",
      handler(html) {
        if (!opts.split) return html;
        const at = html.search(/<meta charset="[^"]*"\s*\/?>/i);
        if (at < 0 || !head) throw new Error(`${page}: no <meta charset> for the language script`);
        const end = html.indexOf(">", at) + 1;
        return `${html.slice(0, end)}\n    <script>${head}</script>${html.slice(end)}`;
      },
    },
    async resolveId(source, importer, opts) {
      if (source === VIRTUAL) return `\0${VIRTUAL}`;
      const r = await this.resolve(source, importer, { ...opts, skipSelf: true });
      const swapped = r ? pageModuleSwap(r.id) : null;
      return swapped && swapped !== r?.id ? swapped : null;
    },
    load(id) {
      return id === `\0${VIRTUAL}` ? `export default ${PLACEHOLDER};` : null;
    },
    generateBundle(_, bundle) {
      const keys = new Set<string>();
      for (const file of Object.values(bundle)) {
        if (file.type !== "chunk") continue;
        for (const id of Object.keys(file.modules)) {
          const clean = id.split("?")[0];
          if (!clean.startsWith(SRC) || !/\.(tsx?|jsx?)$/.test(clean)) continue;
          for (const k of keysIn(readFileSync(clean, "utf8"))) keys.add(k);
        }
      }
      // A module's words that the bundle dropped with the code that said them (a shared module
      // the page uses one function of) stay out: only keys still named in the built code.
      const code = Object.values(bundle)
        .map((f) => (f.type === "chunk" ? f.code : ""))
        .join("\n");
      for (const k of [...keys]) if (!stillNamed(code, k)) keys.delete(k);
      const locales = loadLocales();
      const en = locales.en ?? {};
      const missing = [...keys].filter((k) => !(k in en));
      if (missing.length) this.warn(`${page}: keys not in en.ts: ${missing.join(", ")}`);
      let json: string;
      if (opts.split) {
        const { page: inline, files } = splitStrings(locales, [...keys].sort());
        json = JSON.stringify(inline);
        for (const [code, texts] of Object.entries(files)) {
          this.emitFile({ type: "asset", fileName: `lang/${code}.json`, source: `${JSON.stringify(texts)}\n` });
        }
      } else {
        json = JSON.stringify(packStrings(locales, [...keys].sort()));
      }
      if (opts.dropFallbacks) {
        const keySet = new Set(keys);
        for (const file of Object.values(bundle)) if (file.type === "chunk") file.code = dropFallbacks(file.code, keySet, en);
      }
      let placed = false;
      for (const file of Object.values(bundle)) {
        if (file.type === "chunk" && file.code.includes(PLACEHOLDER)) {
          file.code = file.code.split(PLACEHOLDER).join(`(${json})`);
          placed = true;
        }
      }
      if (!placed) this.error(`${page}: the strings placeholder is not in the bundle`);
      this.info(`${page} strings: ${keys.size} keys × ${Object.keys(locales).length} languages`);
    },
  };
}

/** `cls` (a class from the stylesheet, unescaped) is named nowhere in the page's code: not whole,
 *  and not as a stem a class could be built from (`"anim-` / `` `anim-${…}` ``). */
export function classUnused(code: string, cls: string): boolean {
  if (code.includes(cls)) return false;
  const dash = cls.indexOf("-");
  if (dash < 1) return true;
  const stem = cls.slice(0, dash + 1);
  return !(code.includes(`"${stem}`) || code.includes(`'${stem}`) || code.includes(`\`${stem}`) || code.includes(` ${stem}\${`));
}

/** `sel` without its :not(…), :is(…), :where(…) and :has(…), brackets inside them included. */
function withoutConditions(sel: string): string {
  let out = "";
  for (let i = 0; i < sel.length; ) {
    const open = /^:(?:not|is|where|has)\(/.exec(sel.slice(i));
    if (!open || sel[i - 1] === "\\") {
      out += sel[i++];
      continue;
    }
    i += open[0].length;
    for (let depth = 1; depth && i < sel.length; i++) {
      if (sel[i] === "\\") i++;
      else if (sel[i] === "(") depth++;
      else if (sel[i] === ")") depth--;
    }
  }
  return out;
}

/** Rules of the shared stylesheet (src/index.css's own component classes, which every page gets)
 *  whose classes the page never names. A selector goes only when a class in it is named nowhere;
 *  a class inside `:not()`, `:is()`, `:where()` or `:has()` doesn't count (a missing one there
 *  can't make it match less). A rule goes when all its selectors went, an at-rule when it is left empty. */
export function pruneUnusedClasses(css: string, code: string): string {
  const root = postcss.parse(css);
  const CLASS = /\.((?:[\w-]|\\.)+)/g;
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && /keyframes$/i.test((rule.parent as postcss.AtRule).name)) return;
    const keep = rule.selectors.filter((sel) => {
      // (`:not(#\#)` is the cascade-layers polyfill's specificity, not a real condition)
      // What stands inside :not(), :is(), … need not be there; the classes outside must be.
      for (const m of withoutConditions(sel).matchAll(CLASS)) {
        if (classUnused(code, m[1].replace(/\\/g, ""))) return false;
      }
      return true;
    });
    if (!keep.length) rule.remove();
    else if (keep.length !== rule.selectors.length) rule.selectors = keep;
  });
  let removed = true;
  while (removed) {
    removed = false;
    root.walkAtRules((at) => {
      if (/^(media|supports|layer|container)$/i.test(at.name) && at.nodes && at.nodes.length === 0) {
        at.remove();
        removed = true;
      }
    });
  }
  return root.toString();
}

/** The page's CSS without the shared stylesheet's rules for classes it never names
 *  ([`pruneUnusedClasses`]); runs on the bundle, before the single file is made. */
export function pruneCss(): Plugin {
  return {
    name: "ps5upload-prune-css",
    apply: "build",
    // after Vite's own CSS step has put the stylesheet in the bundle
    enforce: "post",
    generateBundle(_, bundle) {
      const code = Object.values(bundle)
        .map((f) => (f.type === "chunk" ? f.code : f.fileName.endsWith(".html") ? String(f.source) : ""))
        .join("\n");
      for (const file of Object.values(bundle)) {
        if (file.type === "asset" && file.fileName.endsWith(".css")) {
          const before = String(file.source);
          file.source = pruneUnusedClasses(before, code);
          this.info(`css: ${(before.length / 1024).toFixed(1)} → ${(file.source.length / 1024).toFixed(1)} KiB without classes the page never names`);
        }
      }
    },
  };
}

/** The built script files of a bundle that hold a regular expression looking behind, `(?<=…)` or
 * `(?<!…)`: Safari before 16.4 (macOS 11 to 13, iOS 15) cannot build one and stops loading the
 * app there, a black window (#1332). ESLint sees our own source; this sees packages too. */
export function looksBehind(bundle: Record<string, { type: string; code?: string }>): string[] {
  return Object.entries(bundle)
    .filter(([, f]) => f.type === "chunk" && /\(\?<[=!]/.test(f.code ?? ""))
    .map(([name]) => name);
}

/** One language per `:lang()` in the built CSS (postcss/langLists.mjs says why), plus the
 * fallbacks old WebKit needs (postcss/oldWebkit.mjs). Fails the build on what no fallback helps
 * against ([`looksBehind`]). `app`: the app's own pages, which also run on iOS 14. */
export function oneLangPerSelector({ app = false } = {}): Plugin {
  return {
    name: "ps5upload-one-lang-per-selector",
    apply: "build",
    // After Vite's own CSS step has put the stylesheet in the bundle: before that the guest pages'
    // CSS was not there yet, and their `:lang(a,b,…)` lists went out unsplit.
    enforce: "post",
    generateBundle(_, bundle) {
      const behind = looksBehind(bundle);
      if (behind.length) this.error(`${behind.join(", ")}: a regular expression looks behind, (?<=…) or (?<!…); the app would not start before Safari 16.4 (#1332)`);
      for (const file of Object.values(bundle)) {
        if (file.type === "asset" && file.fileName.endsWith(".css") && typeof file.source === "string") {
          file.source = addOldWebkitFallbacks(splitLangLists(file.source), { supports: app });
        }
      }
    },
  };
}
