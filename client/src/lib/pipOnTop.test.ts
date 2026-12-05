import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._a: unknown[]) => undefined);
let tauri = true;
vi.mock("./invokeLogged", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("./tauriEnv", () => ({ isTauriEnv: () => tauri }));

// The remote-play store, without the stream machinery behind it (vitest runs in node).
vi.mock("../state/remotePlay", async () => {
  const { create } = await import("zustand");
  const store = create<{ prefs: { pipOnTop: boolean }; setPrefs: (p: { pipOnTop?: boolean }) => void }>((set, get) => ({
    prefs: { pipOnTop: true },
    setPrefs: (p) => set({ prefs: { ...get().prefs, ...p } }),
  }));
  return { useRemotePlayStore: store };
});

import { useRemotePlayStore } from "../state/remotePlay";
import { applyPipOnTop, togglePipOnTop } from "./pipOnTop";

const setOnTop = (pipOnTop: boolean) =>
  (useRemotePlayStore as unknown as { setState: (p: unknown) => void }).setState({ prefs: { pipOnTop } });

beforeEach(() => {
  invoke.mockClear();
  tauri = true;
  setOnTop(true);
});

describe("Keep on top", () => {
  it("the pin button turns it off, saves it, and tells the app", async () => {
    await togglePipOnTop();
    expect(useRemotePlayStore.getState().prefs.pipOnTop).toBe(false);
    expect(invoke).toHaveBeenCalledWith("pip_set_on_top", { on: false });
  });

  it("a second press turns it back on", async () => {
    await togglePipOnTop();
    await togglePipOnTop();
    expect(useRemotePlayStore.getState().prefs.pipOnTop).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith("pip_set_on_top", { on: true });
  });

  it("a window opening gets the saved choice", async () => {
    setOnTop(false);
    await applyPipOnTop();
    expect(invoke).toHaveBeenCalledWith("pip_set_on_top", { on: false });
  });

  it("asks nothing outside the desktop app (a browser's window is always on top)", async () => {
    tauri = false;
    await togglePipOnTop();
    expect(useRemotePlayStore.getState().prefs.pipOnTop).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("a refused call does not throw", async () => {
    invoke.mockRejectedValueOnce(new Error("no window"));
    await expect(applyPipOnTop(true)).resolves.toBeUndefined();
  });
});
