// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { isDarkTheme, nextTheme, normalizeTheme, parsePair, THEME_WINDOW_COLOR } from "./theme";

describe("THEME_WINDOW_COLOR (a phone's status bar, the Home Screen splash)", () => {
  const css: string = readFileSync(new URL("../index.css", import.meta.url), "utf8");
  const base = (from: string) => css.slice(css.indexOf(from)).match(/--atmosphere-base:\s*(#[0-9a-f]{6})/i)?.[1];

  it("is each theme's window colour in index.css", () => {
    expect(THEME_WINDOW_COLOR.dark).toBe(base("\n:root {"));
    expect(THEME_WINDOW_COLOR.light).toBe(base('\n:root:is([data-theme="light"], [data-theme="peach"]) {'));
    expect(THEME_WINDOW_COLOR.peach).toBe(base('\n:root[data-theme="peach"] {'));
    expect(THEME_WINDOW_COLOR.oled).toBe(base('\n:root[data-theme="oled"] {'));
  });

  it("is what the page and its Home Screen manifest start with", () => {
    const html: string = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    expect(html).toContain(`<meta name="theme-color" content="${THEME_WINDOW_COLOR.dark}" />`);
    const manifest = JSON.parse(
      readFileSync(new URL("../../../engine/crates/ps5upload-engine/src/app_icon/app.webmanifest", import.meta.url), "utf8"),
    ) as { theme_color: string; background_color: string };
    expect(manifest.theme_color).toBe(THEME_WINDOW_COLOR.dark);
    expect(manifest.background_color).toBe(THEME_WINDOW_COLOR.dark);
  });
});

describe("nextTheme (the sun/moon toggle)", () => {
  it("flips between plain light and dark by default", () => {
    expect(nextTheme("dark", { light: "light", dark: "dark" })).toBe("light");
    expect(nextTheme("light", { light: "light", dark: "dark" })).toBe("dark");
  });

  it("goes back to the dark and light the user picked", () => {
    // An OLED user flipping to light and back must land on OLED, not Dark.
    const pair = { light: "peach", dark: "oled" } as const;
    expect(nextTheme("oled", pair)).toBe("peach");
    expect(nextTheme("peach", pair)).toBe("oled");
    expect(nextTheme("light", pair)).toBe("oled");
    expect(nextTheme("dark", pair)).toBe("peach");
  });
});

describe("isDarkTheme", () => {
  it("knows which side each theme is on", () => {
    expect(isDarkTheme("dark")).toBe(true);
    expect(isDarkTheme("oled")).toBe(true);
    expect(isDarkTheme("light")).toBe(false);
    expect(isDarkTheme("peach")).toBe(false);
  });
});

describe("normalizeTheme (stored values, including older versions)", () => {
  it("keeps the four themes", () => {
    for (const t of ["dark", "light", "oled", "peach"]) expect(normalizeTheme(t)).toBe(t);
  });

  it("reads 6.x's Rose as Peach, the warm light theme", () => {
    expect(normalizeTheme("rose")).toBe("peach");
  });

  it("returns null for anything else", () => {
    expect(normalizeTheme(null)).toBeNull();
    expect(normalizeTheme("garbage")).toBeNull();
    expect(normalizeTheme(3)).toBeNull();
  });
});

describe("parsePair (the remembered light and dark)", () => {
  it("reads a stored pair and falls back per side", () => {
    expect(parsePair("peach,oled")).toEqual({ light: "peach", dark: "oled" });
    expect(parsePair("oled,peach")).toEqual({ light: "light", dark: "dark" });
    expect(parsePair(null)).toEqual({ light: "light", dark: "dark" });
    expect(parsePair("peach")).toEqual({ light: "peach", dark: "dark" });
  });
});

describe("the Android app's window colour (#1292)", () => {
  it("is handed the colour of each theme the user picks", async () => {
    const seen: string[] = [];
    (globalThis as { PS5UploadTheme?: unknown }).PS5UploadTheme = { setBackground: (c: string) => seen.push(c) };
    // The page's <html>, enough for applyTheme.
    (globalThis as { document?: unknown }).document = { documentElement: { dataset: {} }, querySelector: () => null };
    try {
      const { useThemeStore } = await import("./theme");
      useThemeStore.getState().setTheme("light");
      useThemeStore.getState().setTheme("oled");
      expect(seen.slice(-2)).toEqual([THEME_WINDOW_COLOR.light, THEME_WINDOW_COLOR.oled]);
    } finally {
      delete (globalThis as { PS5UploadTheme?: unknown }).PS5UploadTheme;
      delete (globalThis as { document?: unknown }).document;
    }
  });

  it("does not break the theme when the bridge throws", async () => {
    (globalThis as { PS5UploadTheme?: unknown }).PS5UploadTheme = {
      setBackground: () => {
        throw new Error("gone");
      },
    };
    (globalThis as { document?: unknown }).document = { documentElement: { dataset: {} }, querySelector: () => null };
    try {
      const { useThemeStore } = await import("./theme");
      expect(() => useThemeStore.getState().setTheme("peach")).not.toThrow();
      expect(useThemeStore.getState().theme).toBe("peach");
    } finally {
      delete (globalThis as { PS5UploadTheme?: unknown }).PS5UploadTheme;
      delete (globalThis as { document?: unknown }).document;
    }
  });
});
