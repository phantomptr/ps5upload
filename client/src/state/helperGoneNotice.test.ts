import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/tauriEnv", () => ({ isTauriEnv: () => true }));

import { installWindowStub } from "../test-utils/storage";
import { useConnectionStore, type HostRuntime } from "./connection";
import { setConsoleSetting } from "./consoleSettings";
import { evaluateHelperGone, resetHelperGone } from "./helperGoneNotice";
import { clearHelperStopped, markHelperStopped } from "./helperStopped";
import { useHelperUpdatePromptStore } from "./helperUpdatePrompt";
import { useRosterStore } from "./roster";
import { useToastStore } from "./toasts";

const H = "192.168.1.77";
const poll = (patch: Partial<HostRuntime>) => {
  useConnectionStore.getState().setHostStatus(H, patch);
  evaluateHelperGone();
};
const toasts = () => useToastStore.getState().toasts;
const wake = () => {
  poll({ payloadStatus: "up", power: "awake", loader: null });
  poll({ payloadStatus: "down", power: "rest", loader: null });
  for (let i = 0; i < 4; i++) poll({ payloadStatus: "down", power: "awake", loader: "up" });
};

beforeEach(() => {
  installWindowStub();
  resetHelperGone();
  useToastStore.getState().dismissAll();
  useConnectionStore.setState({ runtimeByHost: {} });
  useRosterStore.setState({ profiles: [{ id: "a", name: "Living room", host: H }], active_id: "a" });
});
afterEach(() => vi.unstubAllGlobals());

describe("the notice for a PS5 that is back without its helper", () => {
  it("comes once with the default settings, and its button asks for the usual guarded send", () => {
    wake();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].action?.label).toBe("Send helper");
    toasts()[0].action?.onClick();
    expect(useHelperUpdatePromptStore.getState().request?.host).toBe(H);
    useHelperUpdatePromptStore.setState({ request: null });
    // Gone as soon as the helper answers.
    poll({ payloadStatus: "up" });
    expect(toasts()).toHaveLength(0);
  });

  it("not where the person switched Reconnect automatically on: the app sends it there", () => {
    setConsoleSetting("a", "reconnect_after_rest", true);
    wake();
    expect(toasts()).toHaveLength(0);
  });

  it("not for a helper the person stopped", () => {
    markHelperStopped(H);
    wake();
    expect(toasts()).toHaveLength(0);
    clearHelperStopped(H);
  });
});
