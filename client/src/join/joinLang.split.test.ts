import { afterEach, describe, expect, it, vi } from "vitest";
import { langFileUrl, readLangTexts } from "./langPreload";

// The /join page with its languages apart (vite.pagePlugins.ts pageStrings split): it carries
// English, fetches its language's file from beside it, and draws once that came (`langReady`).

const SPLIT = { k: ["a", "b"], l: { en: ["Hello", "Bye"] as (string | 0)[] }, c: ["de", "en", "ja"] };

vi.mock("virtual:join-strings", () => ({ default: SPLIT }));

const html = { lang: "", dir: "" };

async function loadPage(langs: string[], fetchImpl: typeof fetch, search = "") {
  vi.resetModules();
  vi.stubGlobal("navigator", { languages: langs, language: langs[0] });
  vi.stubGlobal("location", { pathname: "/join", search });
  vi.stubGlobal("document", { documentElement: html });
  vi.stubGlobal("fetch", fetchImpl);
  return import("./joinLang");
}

const json = (v: unknown, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(v) } as Response);

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as { __pageLang?: unknown }).__pageLang;
});

describe("the page's language file", () => {
  it("is beside the page on the engine (/join, under a base path too) and on the website (/join/)", () => {
    expect(langFileUrl("de", "/join")).toBe("/join/lang/de.json");
    expect(langFileUrl("de", "/join/")).toBe("/join/lang/de.json");
    expect(langFileUrl("pt-BR", "/base/join")).toBe("/base/join/lang/pt-BR.json");
    expect(langFileUrl("ja", "/ps5upload/join/index.html")).toBe("/ps5upload/join/lang/ja.json");
  });

  it("keeps only texts", () => {
    expect(readLangTexts({ a: "x", b: 1, c: null })).toEqual({ a: "x" });
    expect(readLangTexts([1])).toBeNull();
    expect(readLangTexts("x")).toBeNull();
  });

  it("an English device fetches nothing and is ready at once", async () => {
    const f = vi.fn();
    const { langReady, useTr } = await loadPage(["en-US"], f as unknown as typeof fetch);
    await langReady;
    expect(f).not.toHaveBeenCalled();
    expect(useTr()("a")).toBe("Hello");
  });

  it("another language: its file, English for what it lacks", async () => {
    const f = vi.fn(() => json({ a: "Hallo" }));
    const { langReady, useTr, trStatic } = await loadPage(["de-DE"], f as unknown as typeof fetch);
    await langReady;
    expect(f).toHaveBeenCalledTimes(1);
    expect(String((f.mock.calls[0] as unknown[])[0])).toMatch(/\/lang\/de\.json$/);
    expect(useTr()("a")).toBe("Hallo");
    expect(useTr()("b")).toBe("Bye");
    expect(trStatic("a", "x")).toBe("Hallo");
    expect(html.lang).toBe("de");
  });

  it("takes the fetch the page's first lines started, not a second one", async () => {
    const f = vi.fn(() => json({ a: "nope" }));
    (globalThis as { __pageLang?: unknown }).__pageLang = { code: "ja", texts: Promise.resolve({ a: "こんにちは" }) };
    const { langReady, useTr } = await loadPage(["ja"], f as unknown as typeof fetch);
    await langReady;
    expect(f).not.toHaveBeenCalled();
    expect(useTr()("a")).toBe("こんにちは");
  });

  it("?lang= picks it (the Rooms page's language menu reloads with it)", async () => {
    const f = vi.fn(() => json({ a: "こんにちは" }));
    const { langReady, useTr } = await loadPage(["de-DE"], f as unknown as typeof fetch, "?lang=ja");
    await langReady;
    expect(String((f.mock.calls[0] as unknown[])[0])).toBe("/join/lang/ja.json");
    expect(useTr()("a")).toBe("こんにちは");
  });

  it("no file (offline, an old engine): English, and the page still draws", async () => {
    const { langReady, useTr } = await loadPage(["de"], (() => json(null, false)) as unknown as typeof fetch);
    await langReady;
    expect(useTr()("a")).toBe("Hello");
    const { langReady: r2, useTr: t2 } = await loadPage(["de"], (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch);
    await r2;
    expect(t2()("a")).toBe("Hello");
  });

  it("a file that never comes: English after the wait", async () => {
    vi.useFakeTimers();
    try {
      const { langReady, useTr } = await loadPage(["de"], (() => new Promise(() => {})) as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(8000);
      await langReady;
      expect(useTr()("a")).toBe("Hello");
    } finally {
      vi.useRealTimers();
    }
  });
});
