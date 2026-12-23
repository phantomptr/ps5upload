/**
 * The Play Together guest page (src/join/, #641): `npm run build:join` writes ONE file, script and
 * styles inlined, to engine/crates/ps5upload-engine/src/join_page.html, which the engine embeds
 * and serves at GET /join to a friend who opened the host's link or QR code (the same way /pad is
 * served, vite.pad.config.ts). The same file goes to site/join/index.html, the website's copy that
 * internet invites open (WebRTC, src/join/rtcTransport.ts). Commit both.
 *
 * - Localized: state/lang is swapped for src/join/joinLang.ts, whose strings come from
 *   `virtual:join-strings`: only the keys the page's own modules use (`tr("key"` in their
 *   sources), found after bundling (shared with /pad, vite.pagePlugins.ts). English goes in the
 *   page; every other language is its own file, lang/<code>.json, written beside the page for the
 *   engine (src/join_lang/, embedded by join_lang.rs) and the website (site/join/lang/); the page
 *   fetches its own from its first lines (src/join/langPreload.ts). Commit those too.
 * - The built CSS goes through what the app's does (oneLangPerSelector): older Android WebViews
 *   and Safari 14.0 are friends' phones too.
 * - Budget: the build fails over 906 KiB raw (900 until the picture as a video track,
 *   join/trackPlayer.ts, took 2.4 KiB; nothing it replaces can go: the data channel's picture
 *   stays as its fallback. 904 until "Open on this Wi-Fi", join/lanHint.ts and OpenOnWifi.tsx,
 *   took 1.7 KiB: the page was at 903.3 before it).
 */
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { oneLangPerSelector, pageModuleSwap, pageStrings, pruneCss } from "./vite.pagePlugins";
import { pageCss } from "./vite.pageCss";

// 768 KiB in 12.1.0, once the page stopped importing the host's whole Remote Play store for rpInput
// (state/rpInput.ts): kept close, so that does not creep back in. 804 in 12.6.39: the warning not to
// pick the host's PS5 user took about 2 KiB. 806: the iPhone Home Screen tip (no Fullscreen API there).
// 807: a phone turned sideways in a browser goes full screen, and Safari's bars fold away.
// 808: the Home Screen name, icon and manifest tags (engine app_icon.rs).
// 813: the guest's "nothing moves on that screen?" hint, in every language.
// 840 (was 829): "Play on my PS5" (join/ps5Handoff.ts, Ps5Page.tsx): 4 KiB of code, its strings in 21 languages 15.
// 842 (837.6 measured): the connection's tier in a word beside its way (join/routeTier.ts, in every
// language), about 4 KiB on top of "Play on my PS5".
// 1000 (13.0.0, 993.4 measured): Play Rooms on the page: a room from the website's Rooms list
// (knock, sealed password), the room strip, chat, voice (capture, Opus encode, jitter buffers,
// per-person volume), the responsibility notice and the room's refusals, about 50 KiB of code and
// 100 KiB of their words in 21 languages. The words the page never shows (region names, the Rooms
// list's misses, name and knock hints) live in their own modules so they stay out of it.
// 900 (886.7 measured, was 994.5): the strings go packed (the keys once, not once per language:
// vite.pagePlugins.ts packStrings), words of code the bundle dropped stay out (stillNamed), and
// the shared stylesheet's rules for classes the page never names go (pruneCss).
// 904 (901.1 measured, was 898.9): friend passes on the page (13.0.2): the pass a host gives is
// kept on the device, shown in the hello and in a knock from "Your friends' rooms", so the host
// sees "Played with you before" for a browser guest too; about 2.8 KiB, no new words.
// 912 (904.3 measured): first-use language from the whole device list, and a rejoin that keeps
// its place in a Play Room (13.0.6); about 3 KiB, no new words.
// Raised for 13.0.8, which adds two things to this page, both mostly words in 21 languages:
// viewers in Play Rooms (asking to watch, the viewer's view; about 15 KiB of words and 9 KiB of
// code) and why a connection could not be made (seven sentences with what to do; about 40 KiB,
// the code under 2 KiB). 972 KiB measured with them.
// 690 (682.5 measured, 13.0.8): the page carries English only; each other language is a file of
// its own beside it (lang/<code>.json, 10-30 KiB, 4-7 KiB gzipped), fetched from the page's first
// lines while the rest downloads (src/join/langPreload.ts). Every language cost every guest about
// 300 KiB (90 KiB on the wire): on a slow phone network the page now draws over a second sooner
// than 13.0.7's (scripts/perf-join-page.mjs). A new word costs the page its English only.
// 694 (691.3 measured, 13.1.0): a controller the PS5 keeps refusing is said on the page, and the
// top bar keeps clear of the room strip (#1079); about 1.9 KiB with its English.
// 702 (699.6 measured, 13.1.7): a guest changes their own keyboard keys in the controller check
// (join/guestKeymap.ts, the host's list screens/Play/KeyRemap.tsx); about 8.6 KiB with the
// controls' names in English.
// 706 (704.8 measured, 13.1.10): "Have a room code?" on the website's bare join page (join/CodeBox,
// the hub lookup lib/room/roomCode, the code knock); about 4 KiB with its English.
// 13.1.10 (room safety): the English fallbacks the page's lookups carried, the same words as its
// English table, are dropped from the built code (vite.pagePlugins.ts dropFallbacks), about 8 KiB;
// the budget stays where it was.
// 724 (721.9 measured, 13.1.12): voice and chat the same on every device: the controller
// shortcuts (TOUCHPAD + L1 / R1 / △, lib/room/padChords.ts), ` and Enter, the chat bar, the
// phone's big mic and chat sheet, Mic on/off or push to talk, the first-time tip; about 17 KiB
// with its English.
// 728 (725.9 measured, 13.1.13): the picker banner (never the host's profile) and a room code typed
// on the phone page for PS5Upload Play (join/Ps5Page); about 4 KiB with their English.
// 734 (730.9 measured, 13.1.13): "How do you want to play?" (join/JoinChooser) in place of the
// "Open in the app?" question, and the console code step with the hand-off sealed to the
// console (join/Ps5Page ConsoleStep, ps5Handoff findConsole, sealHandoff); about 5 KiB.
// 740 (738.1 measured): a friend's own DualSense or DualShock 4 touchpad (lib/padTouchpad.ts) and
// keys that swipe it (lib/padSwipe.ts); about 5.5 KiB with their English.
// 742 (740.2 measured): Full screen in a Tesla through a YouTube link, the fragment kept on the
// device for the trip (join/tesla.ts), and its controller tip; about 2 KiB with their English.
// 776 (771.4 measured, 13.1.35): the car's pages (join/PlayPages.tsx: /car and /me, "Play from
// another device" with its code, the hub lookup and the blob's WebCrypto, join/selfCode.ts and
// selfFind.ts, the remembered device's proof), about 29 KiB with their English and styles.
// 824 (814 measured, 13.1.36): /me as a page of its own (your PS5s, this device's name, Forget), the
// steps while Play is started at home (waking, the passcode, why it failed), the shared header, and
// Full screen in a Tesla that measures what it did (join/TeslaFull.tsx, videoFull.ts); about 42 KiB
// with their English. /play, where people start, carries no player (vite.play.config.ts).
// 828 (824.7 measured, 14.0.0): "Press PS" with its button on the picker banner, and a room code box
// where an invite no longer works; under 1 KiB with their English.
const RAW_BUDGET = 828 * 1024;
/** One language's file: the largest (Bengali) is 50.2 KiB with /me and the steps into a game
 *  (13.1.36), 44.3 before. */
const LANG_BUDGET = 53 * 1024;
const OUT = fileURLToPath(new URL("../engine/crates/ps5upload-engine/src/join_page.html", import.meta.url));
/** The same page on the website (https://ps5upload.phantomptr.com/join/, .github/workflows/
 *  pages.yml), where internet invites open (#room=…&k=…&fp=…&hub=…, join/rtcTransport.ts). */
const SITE_OUT = fileURLToPath(new URL("../site/join/index.html", import.meta.url));
/** The page's other languages, one small file each, fetched from beside it (…/join/lang/<code>.json,
 *  src/join/langPreload.ts): the engine embeds its folder (join.rs), the website ships its own. */
const LANG_OUT = [
  fileURLToPath(new URL("../engine/crates/ps5upload-engine/src/join_lang/", import.meta.url)),
  fileURLToPath(new URL("../site/join/lang/", import.meta.url)),
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Everything into index.html, written to the engine's join_page.html. */
function singleFile(): Plugin {
  return {
    name: "ps5upload-join-single-file",
    apply: "build",
    enforce: "post",
    async generateBundle(_, bundle) {
      const html = Object.values(bundle).find((f) => f.type === "asset" && f.fileName.endsWith("index.html"));
      if (!html || html.type !== "asset") return this.error("join: no index.html in the bundle");
      let page = String(html.source);
      for (const [name, file] of Object.entries(bundle)) {
        if (file.type === "chunk") {
          const re = new RegExp(`<script[^>]*src="[^"]*${escapeRe(name)}"[^>]*></script>`);
          if (!re.test(page)) return this.error(`join: ${name} is not referenced by index.html`);
          const code = file.code.replace(/<\/script/gi, "<\\/script");
          page = page.replace(re, () => `<script type="module">${code}</script>`);
        } else if (file.fileName.endsWith(".css")) {
          const re = new RegExp(`<link[^>]*href="[^"]*${escapeRe(name)}"[^>]*>`);
          if (!re.test(page)) return this.error(`join: ${name} is not referenced by index.html`);
          page = page.replace(re, () => `<style>${String(file.source).replace(/<\/style/gi, "<\\/style")}</style>`);
        }
      }
      const raw = Buffer.byteLength(page);
      this.info(`join page: ${(raw / 1024).toFixed(1)} KiB (budget ${RAW_BUDGET / 1024} KiB)`);
      if (raw > RAW_BUDGET) this.error(`join page over budget: ${(raw / 1024).toFixed(1)} KiB`);
      const { mkdirSync, readdirSync, rmSync, writeFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      writeFileSync(OUT, page);
      mkdirSync(dirname(SITE_OUT), { recursive: true });
      writeFileSync(SITE_OUT, page);
      // Each other language beside the page (vite.pagePlugins.ts pageStrings split): the engine's
      // folder (join.rs embeds it) and the website's, only this build's files in each.
      const langs = Object.values(bundle).filter((f) => f.type === "asset" && /^lang\/[\w-]+\.json$/.test(f.fileName));
      if (langs.length < 2) return this.error("join: the language files are not in the bundle");
      for (const f of langs) {
        const n = f.type === "asset" ? Buffer.byteLength(f.source) : 0;
        if (n > LANG_BUDGET) return this.error(`join: ${f.fileName} over budget: ${(n / 1024).toFixed(1)} KiB`);
      }
      for (const dir of LANG_OUT) {
        mkdirSync(dir, { recursive: true });
        for (const f of readdirSync(dir)) if (f.endsWith(".json")) rmSync(join(dir, f));
        for (const f of langs) if (f.type === "asset") writeFileSync(join(dir, f.fileName.slice("lang/".length)), f.source);
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [
    pageStrings("join", { split: true, dropFallbacks: true }),
    pageCss(fileURLToPath(new URL("./src/join/main.tsx", import.meta.url)), pageModuleSwap),
    react(),
    tailwindcss(),
    oneLangPerSelector(),
    pruneCss(),
    singleFile(),
  ],
  build: {
    outDir: fileURLToPath(new URL("./dist-join", import.meta.url)),
    emptyOutDir: true,
    target: "safari14",
    cssCodeSplit: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    modulePreload: false,
    rollupOptions: {
      input: fileURLToPath(new URL("./src/join/index.html", import.meta.url)),
      output: { inlineDynamicImports: true },
    },
  },
});
