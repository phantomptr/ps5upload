// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// From disk: Vitest turns a CSS import, even `?raw`, into an empty string.
const CSS: string = readFileSync(new URL("./index.css", import.meta.url), "utf8");

/** The CSS outside every @layer block: unlayered rules outrank all of Tailwind's layers. */
function unlayered(css: string): string {
  let out = "";
  let depth = 0;
  let layerDepth = -1;
  for (let i = 0; i < css.length; i++) {
    if (layerDepth < 0 && css.startsWith("@layer", i) && /^@layer[^;{]*\{/.test(css.slice(i, i + 80))) {
      layerDepth = depth;
    }
    const c = css[i];
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (depth === layerDepth) {
        layerDepth = -1;
        continue;
      }
    }
    if (layerDepth < 0) out += c;
  }
  return out;
}

describe("global CSS", () => {
  it("never sets a button's font outside a layer, which would beat every text-/font- class", () => {
    expect(CSS.length).toBeGreaterThan(1000);
    const top = unlayered(CSS.replace(/\/\*[\s\S]*?\*\//g, ""));
    expect(top).not.toMatch(/(^|[\s,}])button\s*\{[^}]*font/);
  });

  it("leaves a field's size to a layer, so text-xs or py-1 on an Input or Select applies", () => {
    const top = unlayered(CSS.replace(/\/\*[\s\S]*?\*\//g, ""));
    expect(top).not.toMatch(/(^|[\s,}])\.(input|select|input-sm)\s*\{[^}]*(font-size|padding)\s*:/);
    // The layered block itself is still there.
    expect(CSS).toMatch(/@layer components\s*\{[^@]*\.input,\s*\.select\s*\{[^}]*padding:/);
  });

  it("keeps paths, IDs and sizes in their own order in right-to-left languages", () => {
    expect(CSS).toMatch(
      /:root\[dir="rtl"\] :where\(\.font-mono, code, kbd, samp, pre, \.tabular-nums\)\s*\{\s*unicode-bidi:\s*plaintext;\s*\}/,
    );
  });

  it("ends a hint that is longer than its field in an ellipsis, only while the hint shows", () => {
    expect(CSS).toMatch(/:where\(input, textarea\):placeholder-shown\s*\{\s*text-overflow:\s*ellipsis;\s*\}/);
  });
});

/** WCAG relative luminance of `#rrggbb`. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// The dark themes' accent (#4da3ff) is for text and lines on the dark window; white text on it is
// 2.6:1. What is filled under white text uses the solid accent instead.
describe("text on the accent", () => {
  const plain = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const solids = [...plain.matchAll(/--color-accent-solid:\s*(#[0-9a-f]{6});/g)].map((m) => m[1]);
  const text = [...plain.matchAll(/--color-accent-contrast:\s*(#[0-9a-f]{6});/g)].map((m) => m[1]);

  it("reads at 4.5:1 or better on the solid accent of every theme", () => {
    // Dark (OLED takes dark's), light, peach.
    expect(solids).toHaveLength(3);
    expect(new Set(text)).toEqual(new Set(["#ffffff"]));
    for (const solid of solids) expect(contrast("#ffffff", solid), solid).toBeGreaterThanOrEqual(4.5);
    // The fill of the primary buttons is that same colour.
    expect(plain).toMatch(/--accent-fill:\s*linear-gradient\(var\(--color-accent-solid\), var\(--color-accent-solid\)\);/);
    expect(plain.match(/--accent-fill:/g)).toHaveLength(1);
  });

  it("is never put on the pale accent in the shared styles: the skip link, selected text", () => {
    for (const rule of [/\.skip-link\s*\{[^}]*\}/, /::selection\s*\{[^}]*\}/]) {
      const body = plain.match(rule)?.[0] ?? "";
      expect(body).toContain("color: var(--color-accent-contrast)");
      expect(body).toContain("background: var(--color-accent-solid)");
    }
  });

  it("is never put on the pale accent by a shared component", () => {
    const files = import.meta.glob("./components/**/*.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(20);
    const bad: string[] = [];
    for (const [file, src] of Object.entries(files)) {
      if (file.includes(".test.")) continue;
      src.split("\n").forEach((line, i) => {
        const onAccent = /text-\[var\(--color-(accent-contrast|on-accent)[,)]|text-white/.test(line);
        // A fill drawn over it (BrowseButton) covers the pale colour.
        if (onAccent && line.includes("bg-[var(--color-accent)]") && !line.includes("bg-[image:var(--accent-fill)]")) {
          bad.push(`${file}:${i + 1}`);
        }
      });
    }
    expect(bad).toEqual([]);
  });
});
