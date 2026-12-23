// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { screenOf } from "./warmScreens";

const O = "http://127.0.0.1:19113";
describe("the screen a link goes to", () => {
  it("goes by the first part of the path", () => {
    expect(screenOf("/games", O)).toBe("/games");
    expect(screenOf(`${O}/payloads?tab=send`, O)).toBe("/payloads");
    expect(screenOf("/games/PPSA00001", O)).toBe("/games");
  });
  it("leaves other links alone", () => {
    expect(screenOf("https://github.com/games", O)).toBeNull();
    expect(screenOf("/home", O)).toBeNull();
    expect(screenOf("mailto:someone", O)).toBeNull();
  });
  it("loads each screen the way App.tsx does, so its code is fetched once", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const own = readFileSync(new URL("./warmScreens.ts", import.meta.url), "utf8");
    for (const [, screen] of own.matchAll(/import\("\.\.\/screens\/(\w+)"\)/g)) {
      expect(app).toContain(`import("./screens/${screen}")`);
    }
  });
});
