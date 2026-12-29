import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._a: unknown[]): Promise<unknown> => "");
const info = vi.fn((..._a: unknown[]) => {});
let ios = true;
vi.mock("../../lib/invokeLogged", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("../../state/logs", () => ({ log: { info: (...a: unknown[]) => info(...a) } }));
vi.mock("../../lib/tauriEnv", () => ({ isTauriEnv: () => true }));
vi.mock("../../lib/platform", () => ({
  isAndroid: () => false,
  isIOS: () => ios,
  isMobile: () => ios,
  isMacOrLinuxDesktop: () => !ios,
}));

import { FOCUS_CHECK_MS, PADS_SAID_MS, watchControllers } from "./immersive";

const pad = (id: string) => ({ id, connected: true }) as unknown as Gamepad;

describe("a controller on the iPhone and iPad app after a restart (#1400)", () => {
  let focus = false;
  let active: { tagName: string } | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    ios = true;
    focus = false;
    invoke.mockClear();
    info.mockClear();
    active = null;
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", {
      visibilityState: "visible",
      hasFocus: () => focus,
      get activeElement() {
        return active;
      },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("asks for the focus again until the page has it, and when it is lost later", () => {
    const stop = watchControllers(() => []);
    vi.advanceTimersByTime(2 * FOCUS_CHECK_MS);
    expect(invoke.mock.calls).toEqual([["focus_webview"], ["focus_webview"], ["focus_webview"]]);
    focus = true;
    vi.advanceTimersByTime(3 * FOCUS_CHECK_MS);
    expect(invoke).toHaveBeenCalledTimes(3);
    focus = false;
    vi.advanceTimersByTime(FOCUS_CHECK_MS);
    expect(invoke).toHaveBeenCalledTimes(4);
    stop();
    vi.advanceTimersByTime(20 * FOCUS_CHECK_MS);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(info).not.toHaveBeenCalled();
  });

  it("leaves a box that is being typed in alone", () => {
    active = { tagName: "INPUT" };
    const stop = watchControllers(() => []);
    vi.advanceTimersByTime(3 * FOCUS_CHECK_MS);
    expect(invoke).not.toHaveBeenCalled();
    stop();
  });

  it("only that app asks", () => {
    ios = false;
    const stop = watchControllers(() => []);
    vi.advanceTimersByTime(3 * FOCUS_CHECK_MS);
    expect(invoke).not.toHaveBeenCalled();
    stop();
  });

  it("says once which controllers the page sees", () => {
    const stop = watchControllers(() => [null, pad("DualSense Wireless Controller")]);
    focus = true;
    vi.advanceTimersByTime(3 * PADS_SAID_MS);
    expect(info.mock.calls).toEqual([
      ["remote-play", "controllers: DualSense Wireless Controller; the page has the focus, asked for it 1 times"],
    ]);
    stop();
  });

  it("says when there is none", () => {
    ios = false;
    const stop = watchControllers(() => []);
    vi.advanceTimersByTime(PADS_SAID_MS);
    expect(info.mock.calls).toEqual([["remote-play", "controllers: the page sees none; the page does not have the focus"]]);
    stop();
  });
});
