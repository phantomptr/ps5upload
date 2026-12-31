import { afterEach, describe, expect, it, vi } from "vitest";

import { ANDROID_INVENTORY_WAIT_MS, androidControllerInventory } from "./androidControllers";

// The Android app's inventory of controllers, asked through window.PS5UploadControllers
// (ControllerInventory.kt, step 22 of scripts/release/android-postinit-patch.sh).

/** The app's side: `states` are what state() answers one after another (the last one repeats). */
function bridge(states: string[], answer: string | (() => string)) {
  let i = 0;
  return {
    started: 0,
    polls: 0,
    start() {
      this.started++;
    },
    state() {
      this.polls++;
      return states[Math.min(i++, states.length - 1)];
    },
    take: () => (typeof answer === "function" ? answer() : answer),
  };
}

/** A clock that only moves when the page waits. */
function clock() {
  let t = 5000;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

afterEach(() => vi.unstubAllGlobals());

describe("androidControllerInventory", () => {
  it("is null where there is no such app", async () => {
    expect(await androidControllerInventory()).toBeNull();
    vi.stubGlobal("window", {});
    expect(await androidControllerInventory()).toBeNull();
  });

  it("asks, waits until the app is done, and takes its answer", async () => {
    const b = bridge(["running:build", "running:input_devices", "done"], JSON.stringify({ complete: true, build: { model: "Pixel" }, input_devices: [{ name: "virtio_input_multi_touch_1" }] }));
    const c = clock();
    const r = await androidControllerInventory({ bridge: b, ...c });
    expect(b.started).toBe(1);
    expect(r).toEqual({ complete: true, build: { model: "Pixel" }, input_devices: [{ name: "virtio_input_multi_touch_1" }], waited_ms: 200 });
  });

  it("is found on the window, as the app puts it there", async () => {
    const b = bridge(["done"], '{"complete":true}');
    vi.stubGlobal("window", { PS5UploadControllers: b });
    expect(await androidControllerInventory(clock())).toEqual({ complete: true, waited_ms: 0 });
  });

  it("takes what there is when the app never finishes, and does not wait for ever", async () => {
    // A system call that hangs on one device: the parts read before it are still worth having.
    const b = bridge(["running:audio"], JSON.stringify({ complete: false, state: "running:audio", build: { model: "Odd" } }));
    const c = clock();
    const r = await androidControllerInventory({ bridge: b, ...c });
    expect(r).toEqual({ complete: false, state: "running:audio", build: { model: "Odd" }, waited_ms: ANDROID_INVENTORY_WAIT_MS });
    // One look every 100 ms, and no more once the time is up.
    expect(b.polls).toBeLessThanOrEqual(ANDROID_INVENTORY_WAIT_MS / 100 + 1);
    const short = await androidControllerInventory({ bridge: bridge(["running:usb"], "{}"), waitMs: 300, ...clock() });
    expect(short?.waited_ms).toBe(300);
  });

  it("never throws: a bridge that throws, or answers what is not an object, is an error in the report", async () => {
    const throws = {
      start() {
        throw new Error("Java object is gone");
      },
      state: () => "done",
      take: () => "{}",
    };
    expect(await androidControllerInventory({ bridge: throws, ...clock() })).toEqual({ error: "Java object is gone", waited_ms: 0 });
    for (const bad of ["", "not json", "[1,2]", "null", "5"]) {
      const r = await androidControllerInventory({ bridge: bridge(["done"], bad), ...clock() });
      expect(typeof r?.error, bad).toBe("string");
      expect(Object.keys(r ?? {}).sort(), bad).toEqual(["error", "waited_ms"]);
    }
  });

  it("does not parse an answer far longer than the app ever gives", async () => {
    const huge = JSON.stringify({ input_devices: "x".repeat(700_000) });
    const r = await androidControllerInventory({ bridge: bridge(["done"], huge), ...clock() });
    expect(r?.error).toContain("too long");
    expect(JSON.stringify(r).length).toBeLessThan(200);
  });
});
