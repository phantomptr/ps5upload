import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAY_TAB_KEY, recallRoute, rememberRoute, routeAfterSwitch, setSwitchMode, staysOnConsoleSwitch } from "./consoleRoutes";

describe("consoleRoutes", () => {
  // The node test environment has no localStorage: a minimal in-memory one.
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("goes back to where each console was left", () => {
    rememberRoute("192.168.1.20", "/files?path=/data");
    rememberRoute("192.168.1.21", "/games");
    expect(recallRoute("192.168.1.20")).toBe("/files?path=/data");
    expect(recallRoute("192.168.1.21")).toBe("/games");
  });

  it("knows nothing about a console not used here yet", () => {
    expect(recallRoute("192.168.1.99")).toBeNull();
    expect(recallRoute("")).toBeNull();
  });

  it("treats an address with a port as the same console", () => {
    rememberRoute("192.168.1.20:9113", "/saves");
    expect(recallRoute("192.168.1.20")).toBe("/saves");
  });

  it("keeps the most recently used consoles when the list is long", () => {
    for (let i = 0; i < 40; i++) rememberRoute(`10.0.0.${i}`, `/r${i}`, i);
    expect(recallRoute("10.0.0.0")).toBeNull();
    expect(recallRoute("10.0.0.39")).toBe("/r39");
  });

  it("stays on the Consoles page when another console is picked: it shows the picked one", () => {
    expect(staysOnConsoleSwitch("/connection")).toBe(true);
    expect(staysOnConsoleSwitch("/connection?console=p2&devices=1")).toBe(true);
    expect(staysOnConsoleSwitch("/connection?tab=devices")).toBe(false);
    expect(staysOnConsoleSwitch("/connection?tab=health")).toBe(false);
    expect(staysOnConsoleSwitch("/games")).toBe(false);
  });

  it("stays on Settings › This PS5 and Play › Another device, which follow the picked console", () => {
    expect(staysOnConsoleSwitch("/settings?tab=ps5")).toBe(true);
    expect(staysOnConsoleSwitch("/settings")).toBe(false);
    expect(staysOnConsoleSwitch("/play")).toBe(false);
    window.localStorage.setItem(PLAY_TAB_KEY, "device");
    expect(staysOnConsoleSwitch("/play")).toBe(true);
    expect(staysOnConsoleSwitch("/play?launch=PPSA00001")).toBe(false);
    expect(staysOnConsoleSwitch("/play/setup")).toBe(false);
    window.localStorage.setItem(PLAY_TAB_KEY, "mine");
    expect(staysOnConsoleSwitch("/play")).toBe(false);
  });

  it("a switch stays on the page and view on show", () => {
    expect(routeAfterSwitch("/games", null)).toBeNull();
    expect(routeAfterSwitch("/games", "/settings")).toBeNull();
    expect(routeAfterSwitch("/payloads?tab=running", "/payloads?tab=send")).toBeNull();
  });

  it("one console's own things do not come along", () => {
    // Opening a game on the other PS5 because its id was still in the address would be bad.
    expect(routeAfterSwitch("/play?launch=PPSA00001", null)).toBe("/play");
    expect(routeAfterSwitch("/payloads?tab=send&file=a.elf", "/home")).toBe("/payloads?tab=send");
  });

  it("the same page used there before comes back as it was left", () => {
    expect(routeAfterSwitch("/files?path=/data/a", "/files?path=/mnt/usb0")).toBe("/files?path=/mnt/usb0");
    expect(routeAfterSwitch("/files", "/files")).toBeNull();
  });

  it("the setting brings back the page last used with that console", () => {
    setSwitchMode("last");
    expect(routeAfterSwitch("/games", "/settings")).toBe("/settings");
    expect(routeAfterSwitch("/games", null)).toBeNull();
    expect(routeAfterSwitch("/connection", "/games")).toBeNull();
    setSwitchMode("stay");
    expect(routeAfterSwitch("/games", "/settings")).toBeNull();
  });
});
