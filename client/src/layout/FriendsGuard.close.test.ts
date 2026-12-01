import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
const friendsPlaying = vi.fn();
vi.mock("../lib/rpStopConfirm", () => ({ friendsPlaying: (h: unknown) => friendsPlaying(h) }));

import { windowCloseHandler } from "./FriendsGuard";
import { closeGoesToTray, useTrayStore } from "../state/tray";

const labels = { show: "Show", quit: "Quit", tooltip: "PS5Upload" };
const tr = ((_k: string, _v: unknown, fallback: string) => fallback) as never;

function fakeWindow() {
  return { destroy: vi.fn(async () => {}), minimize: vi.fn(async () => {}) };
}
function fakeEvent() {
  let prevented = false;
  return {
    preventDefault: () => {
      prevented = true;
    },
    get prevented() {
      return prevented;
    },
  };
}

describe("the window's close with the tray / menu bar option", () => {
  beforeEach(() => {
    // The desktop app: Tauri's globals, a desktop user agent.
    const mem = new Map<string, string>();
    const localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    };
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {}, localStorage });
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    invoke.mockReset();
    friendsPlaying.mockReset();
    friendsPlaying.mockResolvedValue(0);
    useTrayStore.setState({ minimize: false, close: false, available: null, active: false, error: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the window when closing goes to the tray (the shell hid it)", async () => {
    invoke.mockResolvedValue({ available: true, active: true });
    await useTrayStore.getState().set({ close: true }, labels);
    expect(closeGoesToTray()).toBe(true);

    const win = fakeWindow();
    const choose = vi.fn();
    const ev = fakeEvent();
    await windowCloseHandler(win, choose, tr)(ev);
    // Not prevented, Tauri's close listener destroys the window: the app quits, the icon goes.
    expect(ev.prevented).toBe(true);
    expect(win.destroy).not.toHaveBeenCalled();
    expect(choose).not.toHaveBeenCalled();
  });

  it("closes as before when the option is off", async () => {
    invoke.mockResolvedValue({ available: true, active: false });
    await useTrayStore.getState().set({ close: false }, labels);
    expect(closeGoesToTray()).toBe(false);
    const ev = fakeEvent();
    await windowCloseHandler(fakeWindow(), vi.fn(), tr)(ev);
    expect(ev.prevented).toBe(false);
  });

  it("closes as before when the tray icon could not be made", async () => {
    invoke.mockRejectedValue(new Error("could not add the tray icon"));
    await useTrayStore.getState().set({ close: true }, labels);
    expect(closeGoesToTray()).toBe(false);
    const ev = fakeEvent();
    await windowCloseHandler(fakeWindow(), vi.fn(), tr)(ev);
    expect(ev.prevented).toBe(false);
  });

  it("only minimize on: closing still closes", async () => {
    invoke.mockResolvedValue({ available: true, active: true });
    await useTrayStore.getState().set({ minimize: true }, labels);
    expect(closeGoesToTray()).toBe(false);
  });

  it("still asks before ending friends' game when the option is off", async () => {
    friendsPlaying.mockResolvedValue(2);
    const win = fakeWindow();
    const choose = vi.fn(async () => "quit");
    const ev = fakeEvent();
    await windowCloseHandler(win, choose, tr)(ev);
    expect(ev.prevented).toBe(true);
    expect(choose).toHaveBeenCalledTimes(1);
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });
});
