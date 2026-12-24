import { describe, expect, it } from "vitest";
import { classUnused, dropFallbacks, looksBehind, packStrings, pruneUnusedClasses, splitStrings, stillNamed } from "./vite.pagePlugins";
import { unpack } from "./src/join/unpackStrings";

describe("built scripts for old Safari (#1332)", () => {
  it("names the files with a regular expression that looks behind", () => {
    const bundle = {
      "a.js": { type: "chunk", code: "const r=new RegExp(`(?<=${x})(?=y)`)" },
      "b.js": { type: "chunk", code: "s.replace(/(?<!a)b/g,'')" },
      // A named group and a look ahead are old enough.
      "c.js": { type: "chunk", code: "/(?<year>\\d+)(?=x)(?!z)/" },
      "d.css": { type: "asset" },
    };
    expect(looksBehind(bundle)).toEqual(["a.js", "b.js"]);
  });
});

describe("guest page strings", () => {
  it("are packed with the keys once and unpack to what each language says", () => {
    const locales = {
      en: { a: "Hello", b: "Bye", c: "Room" },
      de: { a: "Hallo", b: "Bye", c: "Raum" },
      fr: { a: "Bonjour" },
    };
    const p = packStrings(locales, ["a", "b", "c"]);
    expect(p.k).toEqual(["a", "b", "c"]);
    // the same as English (or nothing) is 0: English is the fallback
    expect(p.l.de).toEqual(["Hallo", 0, "Raum"]);
    expect(p.l.fr).toEqual(["Bonjour", 0, 0]);
    expect(unpack(p, "de")).toEqual({ a: "Hallo", c: "Raum" });
    expect(unpack(p, "en")).toEqual(locales.en);
    expect(unpack(p, "xx")).toEqual({});
  });

  it("split: the page carries English and every code, each other language a file by key", () => {
    const locales = {
      en: { a: "Hello", b: "Bye", c: "Room" },
      de: { a: "Hallo", b: "Bye", c: "Raum" },
      fr: { a: "Bonjour" },
    };
    const { page, files } = splitStrings(locales, ["a", "b", "c"]);
    expect(page.l).toEqual({ en: ["Hello", "Bye", "Room"] });
    expect(page.c).toEqual(["de", "en", "fr"]);
    expect(unpack(page, "en")).toEqual(locales.en);
    // what English says is left out: the page falls back to its own English
    expect(files).toEqual({ de: { a: "Hallo", c: "Raum" }, fr: { a: "Bonjour" } });
  });

  it("keep only keys the built code still names", () => {
    const code = 'tr(`join_ok`);x("room_a");y=\'room_b\'';
    expect(stillNamed(code, "join_ok")).toBe(true);
    expect(stillNamed(code, "room_a")).toBe(true);
    expect(stillNamed(code, "room_b")).toBe(true);
    expect(stillNamed(code, "join")).toBe(false);
    expect(stillNamed(code, "usb_skipped_unknown")).toBe(false);
  });
});

describe("guest page fallbacks", () => {
  it("drops an English fallback the page's own English says, and nothing else", () => {
    const en = { a_b: "Hello", c: "Bye {host}", d: "Room" };
    const keys = new Set(["a_b", "c", "d"]);
    // the three call shapes, quoted the minifier's ways
    expect(dropFallbacks('t("a_b",void 0,"Hello")', keys, en)).toBe('t("a_b",void 0)');
    expect(dropFallbacks("t(`a_b`,`Hello`)+u('d',{n:1},'Room')", keys, en)).toBe("t(`a_b`)+u('d',{n:1})");
    // a template with values, other words than English, a key the page doesn't carry: kept
    expect(dropFallbacks("t(`c`,{host:n},`Bye ${n}`)", keys, en)).toBe("t(`c`,{host:n},`Bye ${n}`)");
    expect(dropFallbacks('t("d",void 0,"Rooms")', keys, en)).toBe('t("d",void 0,"Rooms")');
    expect(dropFallbacks('t("x",void 0,"Hello")', keys, { ...en, x: "Hello" })).toBe('t("x",void 0,"Hello")');
    // not the last argument (trStatic's vars after it): kept
    expect(dropFallbacks('s("d","Room",{a:1})', keys, en)).toBe('s("d","Room",{a:1})');
  });
});

describe("guest page stylesheet", () => {
  const code = 'className:"card px-2",b=`lucide-${n}`,c="hover:bg-white/10"';
  it("knows a class the page never names, and one it may build", () => {
    expect(classUnused(code, "card")).toBe(false);
    expect(classUnused(code, "anim-sheet-up")).toBe(true);
    expect(classUnused(code, "lucide-x")).toBe(false);
    expect(classUnused(code, "hover:bg-white/10")).toBe(false);
  });

  it("drops only rules for classes named nowhere", () => {
    const css =
      ".card{color:red}.anim-sheet-up:not(#\\#):not(#\\#){animation:x}" +
      ".card,.support-heart{margin:0}.card:not(.support-heart){padding:0}" +
      "@media (prefers-reduced-motion:reduce){.anim-sheet-up{animation:none}}" +
      ".hover\\:bg-white\\/10:hover{color:blue}@keyframes k{from{opacity:0}}";
    const out = pruneUnusedClasses(css, code);
    expect(out).toContain(".card{color:red}");
    expect(out).not.toContain("anim-sheet-up");
    expect(out).not.toContain("@media");
    expect(out).toContain(".card{margin:0}");
    expect(out).toContain(".card:not(.support-heart){padding:0}");
    expect(out).toContain(".hover\\:bg-white\\/10:hover");
    expect(out).toContain("@keyframes k");
  });

  it("looks past :not() and the like for a class that must be there", () => {
    const code = 'x="card open"';
    const css =
      ".gone:not(.card){a:1}.card:not(.gone,:hover:not(.x)) p{a:2}.card:is(.gone,.open){a:3}" +
      ".gone p:has(.card){a:4}.card:not(#\\#):hover{a:5}:where(.gone) .card{a:6}.sm\\:not\\(x\\):not(.card){a:7}";
    const out = pruneUnusedClasses(css, code);
    expect([1, 2, 3, 4, 5, 6, 7].filter((n) => out.includes(`{a:${n}}`))).toEqual([2, 3, 5, 6]);
  });
});
