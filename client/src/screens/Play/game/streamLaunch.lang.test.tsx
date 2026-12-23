// The box over the picture for a "play on the stream" (#1016): a refused stream showed there in
// English while the error card above it was in the app's language.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The runner is a hook: it runs here as a plain function, one call per render. Effects run at
// once, refs keep their slot between calls, and stores are read straight (no DOM in these tests).
// The app's modules get these through the mock, the store library through React itself.
const fake = vi.hoisted(() => {
  const refs: { current: unknown }[] = [];
  const st = { on: false, slot: 0, refs };
  const hooks: Record<string, (...a: never[]) => unknown> = {
    useEffect: (fn: () => void) => void fn(),
    useRef: (init: unknown) => (refs[st.slot++] ??= { current: init }),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
    useDebugValue: () => {},
    useContext: (c: { _currentValue: unknown }) => c._currentValue,
  };
  return { st, hooks };
});
vi.mock("react", async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const wrapped = Object.fromEntries(
    Object.keys(fake.hooks).map((k) => [
      k,
      (...a: never[]) => (fake.st.on ? fake.hooks[k] : (real[k] as (...a: never[]) => unknown))(...a),
    ]),
  );
  return { ...real, ...wrapped, default: real.default ?? real };
});

import { renderToStaticMarkup } from "react-dom/server";

import { ensureLocale, t } from "../../../i18n";
import { useConnectionStore } from "../../../state/connection";
import { useLangStore } from "../../../state/lang";
import { LaunchStatus } from "./LaunchStatus";
import { HELPER_KEEP_MS, HELPER_WAIT_MS, type RunnerDeps, useStreamLaunch, useStreamLaunchRunner } from "./streamLaunch";

const HOST = "192.168.1.5";
const EN_REFUSED = t("en", "rp_err_refused");

function faked<T>(fn: () => T): T {
  fake.st.slot = 0;
  fake.st.on = true;
  const r = React as unknown as Record<string, unknown>;
  const real = Object.fromEntries(Object.keys(fake.hooks).map((k) => [k, r[k]]));
  Object.assign(r, fake.hooks);
  try {
    return fn();
  } finally {
    Object.assign(r, real);
    fake.st.on = false;
  }
}

const render = (d: Partial<RunnerDeps>) => faked(() => useRunnerOnce(d));
/** The box over the picture as it reads now (the store's live state, not its first one). */
const box = () => faked(() => renderToStaticMarkup(<LaunchStatus />));

function useRunnerOnce(d: Partial<RunnerDeps>) {
  useStreamLaunchRunner({
    playingHost: null,
    streamingHost: null,
    streamFailed: false,
    startStream: async () => {},
    launch: async () => {},
    ...d,
  } as RunnerDeps);
}

describe("a play on the stream that fails", () => {
  beforeEach(() => {
    fake.st.refs.length = 0;
    useStreamLaunch.setState({ pending: null, streamOnly: null });
    useConnectionStore.setState({ host: HOST });
    useLangStore.setState({ lang: "pt-BR" });
  });
  afterEach(() => useLangStore.setState({ lang: "en" }));

  it("says a refused stream once, in the error card with the code, not again over the picture", async () => {
    await ensureLocale("pt-BR");
    useStreamLaunch.getState().request(HOST, { titleId: "PPSA01234", titleName: "Game" });
    render({});
    // Before the fix the Play screen handed over the message itself, worded once (the extra key
    // is what it passed then; the runner now takes only that the stream failed).
    render({ streamFailed: true, streamError: EN_REFUSED } as Partial<RunnerDeps>);
    expect(useStreamLaunch.getState().pending).toBeNull();
    expect(box()).not.toContain("The PS5 refused");
    expect(box()).toBe("");
  });

  it("says its own failures in the language on screen now, not the one at the time", async () => {
    // The failure lands before the language's strings do (Japanese is not loaded yet): worded
    // then, as it was before the fix, it stayed in English.
    useStreamLaunch.getState().request("192.168.1.9", { titleId: "PPSA01234", titleName: "Game" });
    render({});
    expect(useStreamLaunch.getState().pending?.stage).toBe("failed");
    useLangStore.setState({ lang: "ja" });
    await ensureLocale("ja");
    expect(box()).not.toContain("Connect to");
    expect(box()).toContain(t("ja", "rp_launch_not_connected", { name: "192.168.1.9" }));
  });
});

// The game waited two minutes for the helper, then gave up with "Send the helper (Connection),
// then press Play again": out of the stream, and everything asked again.
describe("a play on the stream with no helper on the PS5", () => {
  const helper = (up: boolean) =>
    useConnectionStore.setState({
      host: HOST,
      engineStatus: "up",
      runtimeByHost: { [HOST]: { payloadStatus: up ? "up" : "down" } } as never,
    });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    fake.st.refs.length = 0;
    useStreamLaunch.setState({ pending: null, streamOnly: null });
    useLangStore.setState({ lang: "en" });
    helper(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("offers to send it at once, keeps the game, and starts it when the helper answers", async () => {
    const launched: string[] = [];
    const deps = { playingHost: HOST, streamingHost: HOST, launch: async (t: { titleId: string }) => void launched.push(t.titleId) };
    useStreamLaunch.getState().request(HOST, { titleId: "PPSA01234", titleName: "Game" });
    render(deps);
    render(deps);
    expect(useStreamLaunch.getState().pending?.stage).toBe("helper");
    expect(box()).toContain('data-testid="rp-launch-send-helper"');
    vi.advanceTimersByTime(HELPER_WAIT_MS + 1);
    expect(useStreamLaunch.getState().pending?.stage).toBe("helper");
    expect(box()).toContain("isn&#x27;t running. Send it, and Game starts.");
    expect(launched).toEqual([]);
    helper(true);
    render(deps);
    expect(launched).toEqual(["PPSA01234"]);
  });

  it("gives up in the end: no game starts on someone who went on to something else", () => {
    useStreamLaunch.getState().request(HOST, { titleId: "PPSA01234", titleName: "Game" });
    render({ playingHost: HOST, streamingHost: HOST });
    render({ playingHost: HOST, streamingHost: HOST });
    vi.advanceTimersByTime(HELPER_KEEP_MS + 1);
    expect(useStreamLaunch.getState().pending?.stage).toBe("failed");
  });
});
