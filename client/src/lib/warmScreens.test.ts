// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { screenOf } from "./warmScreens";

const O = "http://127.0.0.1:19113";
const known = { "/games": 1, "/payloads": 1 };
describe("the screen a link goes to", () => {
  it("goes by the first part of the path", () => {
    expect(screenOf("/games", O, known)).toBe("/games");
    expect(screenOf(`${O}/payloads?tab=send`, O, known)).toBe("/payloads");
    expect(screenOf("/games/PPSA00001", O, known)).toBe("/games");
  });
  it("leaves other links alone", () => {
    expect(screenOf("https://github.com/games", O, known)).toBeNull();
    expect(screenOf("/home", O, known)).toBeNull();
    expect(screenOf("mailto:someone", O, known)).toBeNull();
  });
  it("App.tsx names real routes for the screens it warms", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const list = /startWarmingScreens\(\{([\s\S]*?)\}\)/.exec(app)![1];
    const routes = [...list.matchAll(/"(\/[a-z-]+)": (\w+),/g)];
    expect(routes.length).toBeGreaterThan(10);
    for (const [, route, screen] of routes) {
      const at = app.indexOf(`path="${route}"`);
      expect(at, route).toBeGreaterThan(0);
      expect(app.slice(at, at + 700), route).toContain(`<${screen}`);
    }
  });
});
