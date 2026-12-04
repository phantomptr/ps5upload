import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("./invokeLogged", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("./tauriEnv", () => ({ isTauriEnv: () => true }));

import { applyPipShape, pipShape, shapeWatcher, togglePipKeepShape } from "./pipShape";
import { useRemotePlayStore } from "../state/remotePlay";

describe("pipShape", () => {
  it("passes a stream's shape through", () => {
    expect(pipShape(16 / 9)).toBeCloseTo(16 / 9);
    expect(pipShape(4 / 3)).toBeCloseTo(4 / 3);
    expect(pipShape(21 / 9)).toBeCloseTo(21 / 9);
  });

  it("falls back to 16:9 for anything unusable", () => {
    for (const bad of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 100]) {
      expect(pipShape(bad)).toBeCloseTo(16 / 9);
    }
  });
});

describe("shapeWatcher", () => {
  it("sends the first shape and then only changes", () => {
    const sent: number[] = [];
    const watch = shapeWatcher((s) => sent.push(s));
    watch(16 / 9);
    watch(16 / 9);
    watch(Number.NaN); // still 16:9
    watch(4 / 3);
    watch(4 / 3);
    expect(sent.map((s) => s.toFixed(3))).toEqual([(16 / 9).toFixed(3), (4 / 3).toFixed(3)]);
  });
});

describe("Keep the picture's shape", () => {
  beforeEach(() => invoke.mockReset());

  it("sends the choice and the shape to the desktop app", async () => {
    await applyPipShape(true, 4 / 3);
    expect(invoke).toHaveBeenCalledWith("pip_set_shape", { keep: true, shape: 4 / 3 });
    await applyPipShape(false, Number.NaN);
    expect(invoke).toHaveBeenLastCalledWith("pip_set_shape", { keep: false, shape: 16 / 9 });
  });

  it("the button flips and saves the choice", async () => {
    const before = useRemotePlayStore.getState().prefs.pipKeepShape;
    await togglePipKeepShape();
    expect(useRemotePlayStore.getState().prefs.pipKeepShape).toBe(!before);
    expect(invoke).toHaveBeenLastCalledWith("pip_set_shape", { keep: !before, shape: 16 / 9 });
    await togglePipKeepShape();
    expect(useRemotePlayStore.getState().prefs.pipKeepShape).toBe(before);
  });

  it("a failed call is only a warning", async () => {
    invoke.mockRejectedValueOnce(new Error("no"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(applyPipShape(true, 16 / 9)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
