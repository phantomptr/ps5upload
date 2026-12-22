import { afterEach, describe, expect, it, vi } from "vitest";

import { homeAssistant, type HomeAssistantView } from "../../api/homeAssistant";
import { haPatch, haWords } from "./HomeAssistantSettings";

const words = haWords(((_k: string, _v: unknown, fallback: string) => fallback) as Parameters<typeof haWords>[0]);
const view: HomeAssistantView = {
  enabled: true,
  host: "192.168.1.20",
  port: 1883,
  user: "ha",
  has_password: true,
  control: false,
  connected: true,
  error: "",
  consoles: [],
};

afterEach(() => vi.unstubAllGlobals());

describe("Settings › Home Assistant", () => {
  it("reads an answer with nothing in it as switched off, not as a crash", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    expect(await homeAssistant()).toEqual({
      ...view, enabled: false, host: "", user: "", has_password: false, connected: false,
    });
  });

  it("leaves the kept password alone unless one is typed", () => {
    const d = { host: " broker.local ", port: "1884", user: " ha ", password: "" };
    const p = haPatch(d, view, words);
    expect(p).toMatchObject({ enabled: true, host: "broker.local", port: 1884, user: "ha" });
    expect(p).not.toHaveProperty("password");
    expect(p).not.toHaveProperty("control");
    expect(haPatch({ ...d, password: "new" }, view, words).password).toBe("new");
  });

  it("drops the password with the user it belonged to", () => {
    const d = { host: "h", port: "", user: "", password: "" };
    expect(haPatch(d, view, words)).toMatchObject({ password: "", port: 0 });
    expect(haPatch(d, { ...view, has_password: false }, words)).not.toHaveProperty("password");
  });

  it("names every entity in the app's language", () => {
    expect(words).toEqual({
      state: "State",
      game: "Game",
      cpu: "CPU temperature",
      soc: "SoC temperature",
      wake: "Wake",
      rest: "Rest mode",
    });
  });
});
