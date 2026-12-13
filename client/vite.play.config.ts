/**
 * The website's Play page (src/playpage/, 13.1.36): `npm run build:play` writes ONE file, script and
 * styles inlined, to site/play/index.html (https://ps5upload.phantomptr.com/play/), its languages
 * beside it (site/play/lang/), as the Rooms page's (vite.rooms.config.ts). The engine's built-in hub
 * serves the same files. No player: Play my PS5 and a room open the join page, which has it, so this
 * one opens fast. Commit the files.
 * Budget: 344 KiB raw (333 measured: React, the room list's reader, the codes, its styles).
 */
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { oneLangPerSelector, pageModuleSwap, pageStrings, pruneCss } from "./vite.pagePlugins";
import { pageCss } from "./vite.pageCss";

const RAW_BUDGET = 344 * 1024;
/** One language's file. */
const LANG_BUDGET = 12 * 1024;
const SITE_OUT = fileURLToPath(new URL("../site/play/index.html", import.meta.url));
const LANG_OUT = fileURLToPath(new URL("../site/play/lang/", import.meta.url));

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function singleFile(): Plugin {
  return {
    name: "ps5upload-play-single-file",
    apply: "build",
    enforce: "post",
    async generateBundle(_, bundle) {
      const html = Object.values(bundle).find((f) => f.type === "asset" && f.fileName.endsWith("index.html"));
      if (!html || html.type !== "asset") return this.error("play: no index.html in the bundle");
      let page = String(html.source);
      for (const [name, file] of Object.entries(bundle)) {
        if (file.type === "chunk") {
          const re = new RegExp(`<script[^>]*src="[^"]*${escapeRe(name)}"[^>]*></script>`);
          if (!re.test(page)) return this.error(`play: ${name} is not referenced by index.html`);
          const code = file.code.replace(/<\/script/gi, "<\\/script");
          page = page.replace(re, () => `<script type="module">${code}</script>`);
        } else if (file.fileName.endsWith(".css")) {
          const re = new RegExp(`<link[^>]*href="[^"]*${escapeRe(name)}"[^>]*>`);
          if (!re.test(page)) return this.error(`play: ${name} is not referenced by index.html`);
          page = page.replace(re, () => `<style>${String(file.source).replace(/<\/style/gi, "<\\/style")}</style>`);
        }
      }
      const raw = Buffer.byteLength(page);
      this.info(`play page: ${(raw / 1024).toFixed(1)} KiB (budget ${RAW_BUDGET / 1024} KiB)`);
      if (raw > RAW_BUDGET) this.error(`play page over budget: ${(raw / 1024).toFixed(1)} KiB`);
      const { mkdirSync, readdirSync, rmSync, writeFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      mkdirSync(dirname(SITE_OUT), { recursive: true });
      writeFileSync(SITE_OUT, page);
      // Each other language beside the page (vite.pagePlugins.ts pageStrings split), only this
      // build's files.
      const langs = Object.values(bundle).filter((f) => f.type === "asset" && /^lang\/[\w-]+\.json$/.test(f.fileName));
      if (langs.length < 2) return this.error("play: the language files are not in the bundle");
      for (const f of langs) {
        const n = f.type === "asset" ? Buffer.byteLength(f.source) : 0;
        if (n > LANG_BUDGET) return this.error(`play: ${f.fileName} over budget: ${(n / 1024).toFixed(1)} KiB`);
      }
      mkdirSync(LANG_OUT, { recursive: true });
      for (const f of readdirSync(LANG_OUT)) if (f.endsWith(".json")) rmSync(join(LANG_OUT, f));
      for (const f of langs) if (f.type === "asset") writeFileSync(join(LANG_OUT, f.fileName.slice("lang/".length)), f.source);
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [
    pageStrings("play", { split: true, dropFallbacks: true }),
    pageCss(fileURLToPath(new URL("./src/playpage/main.tsx", import.meta.url)), pageModuleSwap),
    react(),
    tailwindcss(),
    oneLangPerSelector(),
    pruneCss(),
    singleFile(),
  ],
  build: {
    outDir: fileURLToPath(new URL("./dist-play", import.meta.url)),
    emptyOutDir: true,
    target: "safari14",
    cssCodeSplit: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    modulePreload: false,
    rollupOptions: {
      input: fileURLToPath(new URL("./src/playpage/index.html", import.meta.url)),
      output: { inlineDynamicImports: true },
    },
  },
});
