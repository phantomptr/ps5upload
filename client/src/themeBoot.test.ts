// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
// @ts-expect-error -- as above.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { THEME_WINDOW_COLOR } from "./state/theme";

const SRC: string = readFileSync(new URL("../public/theme-boot.js", import.meta.url), "utf8");

function run(stored: string | null, throws = false) {
  const attrs: Record<string, string> = {};
  const document = { documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v) } };
  const window = {
    localStorage: {
      getItem: (k: string) => {
        if (throws) throw new Error("blocked");
        return k === "ps5upload.theme" ? stored : null;
      },
    },
  };
  vm.runInNewContext(SRC, { window, document });
  return attrs["data-theme"];
}

describe("theme before the first paint (#1292)", () => {
  it("is plain ES5", () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code).not.toMatch(/=>|`|\bconst\b|\blet\b|\?\.|\?\?|\bclass\b|\basync\b|\bawait\b|\.\.\./);
  });

  it("puts the saved light theme on <html> and leaves dark as the default", () => {
    expect(run("light")).toBe("light");
    expect(run("peach")).toBe("peach");
    expect(run("rose")).toBe("peach");
    expect(run("oled")).toBe("oled");
    expect(run("dark")).toBeUndefined();
    expect(run(null)).toBeUndefined();
    expect(run("nonsense")).toBeUndefined();
  });

  it("does nothing without storage", () => {
    expect(run("light", true)).toBeUndefined();
  });

  it("knows every theme the app has", () => {
    for (const t of Object.keys(THEME_WINDOW_COLOR)) {
      expect(SRC.includes(`"${t}"`) || t === "dark").toBe(true);
    }
  });
});
