// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PLAY_TAB_KEY } from "../../../lib/consoleRoutes";
import { safeGetItem, safeSetItem } from "../../../lib/safeStorage";
import { REQUEST_AWAY_MS, REQUEST_FRESH_MS, launchExpired, useStreamLaunch, waitingAsk } from "./streamLaunch";

// Home's Play card asks the Play screen for the stream instead of starting it: the screen's
// Start has guards (leave a friend's game first, a payload that blocks the picture).
describe("a stream asked for from another screen", () => {
  beforeEach(() => useStreamLaunch.setState({ pending: null, streamOnly: null }));

  it("is handed to the stream panel once", () => {
    useStreamLaunch.getState().requestStream("192.168.1.5");
    expect(useStreamLaunch.getState().streamOnly).toBe("192.168.1.5");
    expect(useStreamLaunch.getState().takeStream()).toBe("192.168.1.5");
    expect(useStreamLaunch.getState().streamOnly).toBeNull();
    expect(useStreamLaunch.getState().takeStream()).toBeNull();
  });

  it("is not a game launch, and leaves one alone", () => {
    useStreamLaunch.getState().request("192.168.1.5", { titleId: "PPSA01234", titleName: "Game" });
    useStreamLaunch.getState().requestStream("192.168.1.5");
    expect(useStreamLaunch.getState().pending?.titleId).toBe("PPSA01234");
    useStreamLaunch.getState().takeStream();
    expect(useStreamLaunch.getState().pending?.titleId).toBe("PPSA01234");
  });
});

// Asked for on Home with Rooms as Play's last tab, it waited there and started the PS5 whenever
// Play here was opened next.
describe("a request nobody took", () => {
  beforeEach(() => {
    // The node test environment has no localStorage.
    const kept = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) },
    });
    vi.useFakeTimers();
    useStreamLaunch.setState({ pending: null, streamOnly: null });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens Play on the stream's own tab, not the last one", () => {
    safeSetItem(PLAY_TAB_KEY, "rooms");
    useStreamLaunch.getState().requestStream("192.168.1.5");
    expect(safeGetItem(PLAY_TAB_KEY)).toBe("mine");
    expect(waitingAsk(useStreamLaunch.getState())?.host).toBe("192.168.1.5");
    safeSetItem(PLAY_TAB_KEY, "together");
    useStreamLaunch.getState().takeStream();
    useStreamLaunch.getState().request("192.168.1.5", { titleId: "PPSA01234", titleName: "Game" });
    expect(safeGetItem(PLAY_TAB_KEY)).toBe("mine");
    expect(waitingAsk(useStreamLaunch.getState())?.host).toBe("192.168.1.5");
  });

  it("is dropped after a few seconds", () => {
    useStreamLaunch.getState().requestStream("192.168.1.5");
    useStreamLaunch.getState().request("192.168.1.5", { titleId: "PPSA01234", titleName: "Game" });
    vi.advanceTimersByTime(REQUEST_FRESH_MS + 1);
    expect(waitingAsk(useStreamLaunch.getState())).toBeNull();
    expect(useStreamLaunch.getState().takeStream()).toBeNull();
    expect(launchExpired(useStreamLaunch.getState().pending!)).toBe(true);
  });

  it("is let go when Play was left with it under way a while ago", () => {
    useStreamLaunch.getState().request("192.168.1.5", { titleId: "PPSA01234", titleName: "Game" });
    useStreamLaunch.getState().set({ taken: true });
    vi.advanceTimersByTime(REQUEST_FRESH_MS * 4);
    expect(launchExpired(useStreamLaunch.getState().pending!)).toBe(false);
    useStreamLaunch.getState().set({ leftAt: Date.now() });
    vi.advanceTimersByTime(REQUEST_AWAY_MS + 1);
    expect(launchExpired(useStreamLaunch.getState().pending!)).toBe(true);
  });
});

describe("Home's Play card", () => {
  const card: string = readFileSync(new URL("../../Home/PlayCard.tsx", import.meta.url), "utf8");
  it("asks the Play screen for the stream and never starts Remote Play by itself", () => {
    expect(card).toContain("useStreamLaunch.getState().requestStream(profile.host)");
    expect(card).not.toMatch(/useRemotePlayStore\s*\.getState\(\)\s*\.start\(/);
  });
});
