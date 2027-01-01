import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { slidesOf, type YearData } from "./model";
import { escapeHtml, yearHtml } from "./yearHtml";
import { YearSlide } from "./YearSlide";
import type { Translator } from "../state/lang";

const words = (_key: string, vars?: Record<string, string | number>, fallback = "") =>
  fallback.replace(/\{(\w+)\}/g, (_m: string, k: string) => String(vars?.[k] ?? ""));
const tr = words as Translator;

const EVIL = `<img src=x onerror=alert(1)>"'</style><script src="https://evil.example/x.js"></script>`;
const PIXEL = "data:image/png;base64,iVBORw0KGgo=";
const day = new Date(2026, 4, 3, 20).getTime();

function file(data: YearData, pictures: Record<string, string> = {}): string {
  const slides = slidesOf(data)
    .map((slide) => renderToStaticMarkup(<YearSlide slide={slide} data={data} pictures={pictures} tr={tr} lang="en" />))
    .join("");
  return yearHtml({ title: `My 2026 ${EVIL}`, lang: "en", dir: "ltr", css: ".yr-slide{color:#fff}", slides });
}

const full: YearData = {
  year: 2026,
  console: "PS5",
  app: "PS5Upload",
  totalSecs: 360_000,
  games: 1,
  from: day,
  gaps: true,
  top: [{ id: "PPSA00001", name: EVIL, secs: 360_000, sessions: 3, first: day, last: day }],
  trophies: { counts: { platinum: 1, gold: 2, silver: 3, bronze: 4 }, platinums: [{ game: EVIL, at: day }], note: EVIL },
  patterns: { month: { at: day, secs: 1 }, longest: { at: day, secs: 7500, game: EVIL }, hours: new Array(24).fill(1) },
  users: [
    { name: EVIL, secs: 100, most: EVIL },
    { name: "Ben", secs: 50 },
  ],
};

describe("the saved file", () => {
  it("has every name escaped and no script", () => {
    const html = file(full);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img src=x/i);
    expect(html).not.toMatch(/<[^>]*\son\w+=/i);
    expect(html.match(/&lt;img src=x/g)!.length).toBeGreaterThanOrEqual(8);
    // Its one style element ends where it should.
    expect(html.match(/<\/style>/g)).toHaveLength(1);
  });

  it("points nowhere, and may load nothing", () => {
    const named = { ...full, top: [{ ...full.top[0], name: "One" }], trophies: undefined, patterns: undefined, users: [] };
    const html = file(named, { "cover-PPSA00001": PIXEL, "back-PPSA00001": PIXEL });
    const body = html.slice(html.indexOf("<main>"));
    expect(body).not.toMatch(/https?:|\/\/|url\(/i);
    for (const [, src] of html.matchAll(/\s(?:src|href)="([^"]*)"/g)) expect(src).toBe(PIXEL);
    expect(html).toContain(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`);
  });

  it("says the numbers, and since when they count", () => {
    const html = file(full);
    for (const text of ["100 h", "since May 3, 2026, with gaps", "2h 5m", "May", "Who played"]) expect(html).toContain(text);
  });

  it("cannot be left by a style or a title", () => {
    expect(escapeHtml(`<a b="c" d='e'>&`)).toBe("&lt;a b=&quot;c&quot; d=&#39;e&#39;&gt;&amp;");
    expect(yearHtml({ title: "t", lang: "en", dir: "rtl", css: "a{}</style><script>", slides: "" }).match(/<\/style>/g)).toHaveLength(1);
  });
});
