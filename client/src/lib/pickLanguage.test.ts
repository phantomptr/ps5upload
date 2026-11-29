import { afterEach, describe, expect, it, vi } from "vitest";

import faqShell from "../../../scripts/site-faq.html?raw";
import siteHome from "../../../site/index.html?raw";
import siteShare from "../../../site/share/index.html?raw";
import { chosenLang } from "../join/pageLangChoice";
import { LANGUAGE_LIST } from "./languageNames";
import { deviceLanguages, firstUseLanguage, pickLanguage } from "./pickLanguage";

const SHIPPED = LANGUAGE_LIST.map((l) => l.code);

/** Device tag, and the shipped language it must open in. */
const CASES: [string, string][] = [
  ["zh-TW", "zh-TW"],
  ["zh-HK", "zh-TW"],
  ["zh-MO", "zh-TW"],
  ["zh-Hant", "zh-TW"],
  ["zh-Hant-HK", "zh-TW"],
  ["zh-Hant-CN", "zh-TW"],
  ["zh-CN", "zh-CN"],
  ["zh-SG", "zh-CN"],
  ["zh-Hans", "zh-CN"],
  ["zh-Hans-CN", "zh-CN"],
  ["zh-Hans-HK", "zh-CN"],
  ["zh-Hans-TW", "zh-CN"],
  ["zh", "zh-CN"],
  ["zh-tw", "zh-TW"],
  ["zh_TW", "zh-TW"],
  ["pt-BR", "pt-BR"],
  ["pt-PT", "pt-BR"],
  ["pt", "pt-BR"],
  ["en-GB", "en"],
  ["en-US", "en"],
  ["es-419", "es"],
  ["de-AT", "de"],
  ["fr-CA", "fr"],
  ["JA-jp", "ja"],
  ["de_DE.UTF-8", "de"],
  ["fa-IR", "fa"],
];

describe("pickLanguage", () => {
  it("matches region and script variants to a shipped language", () => {
    for (const [tag, want] of CASES) expect([tag, pickLanguage([tag], SHIPPED)]).toEqual([tag, want]);
  });

  it("takes pt-PT itself when it is shipped, and the bare code before a regional one", () => {
    const have = ["en", "pt-BR", "pt-PT", "es-419", "es"];
    expect(pickLanguage(["pt-PT"], have)).toBe("pt-PT");
    expect(pickLanguage(["pt-BR"], have)).toBe("pt-BR");
    expect(pickLanguage(["pt-AO"], have)).toBe("pt-BR");
    expect(pickLanguage(["es-MX"], have)).toBe("es");
  });

  it("moves on to the next language in the list before English", () => {
    expect(pickLanguage(["sv-SE", "de-DE", "en-US"], SHIPPED)).toBe("de");
    expect(pickLanguage(["sv", "nl", "zh-HK"], SHIPPED)).toBe("zh-TW");
    // English in the list is a real wish: it is not skipped for a later language.
    expect(pickLanguage(["en-GB", "de"], SHIPPED)).toBe("en");
  });

  it("is English when nothing matches", () => {
    expect(pickLanguage(["sv-SE", undefined, null, "", "C", "*"], SHIPPED)).toBe("en");
    expect(pickLanguage([], SHIPPED)).toBe("en");
  });
});

describe("deviceLanguages", () => {
  it("is navigator.languages in order, then navigator.language", () => {
    expect(deviceLanguages({ languages: ["sv-SE", "de"], language: "sv-SE" })).toEqual(["sv-SE", "de"]);
    expect(deviceLanguages({ languages: [], language: "ja-JP" })).toEqual(["ja-JP"]);
    expect(deviceLanguages({ language: "ko" })).toEqual(["ko"]);
    expect(deviceLanguages({})).toEqual([]);
  });
});

describe("a saved choice wins", () => {
  it("over the device's language, unless it is no longer shipped", () => {
    expect(firstUseLanguage("ko", SHIPPED, ["de-DE"])).toBe("ko");
    expect(firstUseLanguage("en", SHIPPED, ["de-DE"])).toBe("en");
    expect(firstUseLanguage(null, SHIPPED, ["de-DE"])).toBe("de");
    expect(firstUseLanguage("", SHIPPED, ["zh-HK"])).toBe("zh-TW");
    expect(firstUseLanguage("xx", SHIPPED, ["fr-FR"])).toBe("fr");
    expect(firstUseLanguage(null, SHIPPED, [])).toBe("en");
  });

  describe("in the app and the console page", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    function device(saved: Record<string, string>, languages: string[]) {
      const store = new Map(Object.entries(saved));
      const storage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      };
      vi.stubGlobal("localStorage", storage);
      vi.stubGlobal("window", { localStorage: storage });
      vi.stubGlobal("navigator", { languages, language: languages[0] });
      vi.resetModules();
      return store;
    }

    it("the app opens in the device's language, then keeps the one picked by hand", async () => {
      const store = device({}, ["sv-SE", "zh-HK", "en-US"]);
      let lang = await import("../state/lang");
      expect(lang.useLangStore.getState().lang).toBe("zh-TW");
      // Nothing is saved until the user picks: a later change of the device's language is followed.
      expect(store.has("ps5upload.lang")).toBe(false);
      lang.useLangStore.getState().setLang("en");
      expect(store.get("ps5upload.lang")).toBe("en");

      vi.resetModules();
      lang = await import("../state/lang");
      expect(lang.useLangStore.getState().lang).toBe("en");
    });

    it("the console page does the same", async () => {
      device({}, ["sv-SE", "pt-PT"]);
      let strings = await import("../console/strings");
      expect(strings.getLanguage()).toBe("pt-BR");

      device({ "ps5upload.console.lang": "ja" }, ["de-DE"]);
      strings = await import("../console/strings");
      expect(strings.getLanguage()).toBe("ja");
    });
  });

  it("on the join, pad and rooms pages: the address, then a saved choice, then the device", () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null });
    try {
      expect(chosenLang(SHIPPED, "")).toBeNull();
      saved.set("ps5upload.site.lang", "fr");
      expect(chosenLang(SHIPPED, "")).toBe("fr");
      saved.set("ps5upload.lang", "ko");
      expect(chosenLang(SHIPPED, "")).toBe("ko");
      expect(chosenLang(SHIPPED, "?lang=de")).toBe("de");
      expect(chosenLang(SHIPPED, "?lang=nope")).toBe("ko");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the website's inline matcher (no build step, so a copy)", () => {
  const pages: [string, string][] = [
    ["site/index.html", siteHome],
    ["scripts/site-faq.html", faqShell],
    ["site/share/index.html", siteShare],
  ];

  function sitePick(html: string): (tag: string) => string | null {
    const m = /var pick = (function \(c\) \{[\s\S]*?\n\s*\});/.exec(html);
    if (!m) throw new Error("no pick() in the page");
    return new Function("codes", `return ${m[1]}`)(SHIPPED) as (tag: string) => string | null;
  }

  it.each(pages)("%s gives what the apps' matcher gives", (_name, html) => {
    const pick = sitePick(html);
    for (const [tag, want] of CASES) expect([tag, pick(tag)]).toEqual([tag, want]);
    // No match is null there: the page then tries the visitor's next language.
    for (const tag of ["sv-SE", "nl", "xx"]) expect(pick(tag)).toBeNull();
  });

  it.each(pages)("%s reads the whole language list, and a choice first", (_name, html) => {
    expect(html).toContain("[].concat(navigator.languages || [], [navigator.language])");
    expect(html).toMatch(/get\("lang"\)\) \|\| pick\(localStorage\.getItem\("ps5upload\.site\.lang"\)\)/);
  });

  it("the home page and the FAQ list every shipped language", () => {
    for (const html of [siteHome, faqShell]) {
      const codes = JSON.parse(/var codes = (\[[^\]]*\]);/.exec(html)![1]) as string[];
      expect([...codes].sort()).toEqual([...SHIPPED].sort());
    }
  });
});
