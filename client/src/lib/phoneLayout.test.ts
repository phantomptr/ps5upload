// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { PHONE_LAYOUT_QUERY } from "./phoneLayout";

const css: string = readFileSync(new URL("../index.css", import.meta.url), "utf8");

describe("the phone layout's query", () => {
  it("is the `phone:` variant's, so the script and the styles agree on what a phone is", () => {
    const variant = css.match(/@custom-variant phone \{\s*@media ([^{]+)\{/);
    expect(variant?.[1].trim()).toBe(PHONE_LAYOUT_QUERY);
  });

  it("is where the selection bar hides the bottom navigation (#936)", () => {
    expect(css).toContain(`@media ${PHONE_LAYOUT_QUERY} {\n  html[data-selection-bar] [data-bottom-nav]`);
  });
});

describe("the phone's bottom bar (#936)", () => {
  const source = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

  it("is 54px at least, so less its padding (0.25rem) and edge a tab keeps the 44px a finger needs", () => {
    const [, rem, px] = css.match(/--nav-bar-h: max\(([\d.]+)rem, (\d+)px\);/)!.map(Number);
    // The app's text sizes, in px for 1rem.
    for (const root of [14, 15, 16, 17, 18, 20, 22, 24])
      expect(Math.max(rem * root, px) - 2 * 0.25 * root - 2, `${root}px`).toBeGreaterThanOrEqual(44);
  });

  it("has one height and one place, for the bars that take its place, what floats over it and the page's room", () => {
    const place = "bottom-[calc(var(--safe-bottom)_+_var(--nav-bar-gap))]";
    expect(source("../layout/TabNav.tsx")).toContain(`${place} z-40 flex h-(--nav-bar-h)`);
    expect(source("../screens/FileSystem/PhoneBars.tsx").split(`${place} z-40 flex min-h-(--nav-bar-h)`)).toHaveLength(3);
    expect(source("../layout/ActivityBar.tsx")).toContain(
      "bottom-[calc(var(--safe-bottom)_+_var(--nav-bar-gap)_+_var(--nav-bar-h)_+_0.5rem)]",
    );
    expect(source("../App.tsx")).toContain("bottom-[calc(var(--float-bottom)+0.5rem)]");
    expect(css.match(/--float-bottom: calc\(var\(--nav-bar-gap\) \+ var\(--nav-bar-h\)[^;]*var\(--safe-bottom\)/g)).toHaveLength(2);
  });
});
