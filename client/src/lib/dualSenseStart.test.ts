import { beforeEach, describe, expect, it, vi } from "vitest";

// The desktop app: the look for a DualSense at the start of a stream (#1009, #1013).
const raw = vi.fn();
const logged = vi.fn();
const listeners = new Map<string, () => void>();
const unlisten = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => raw(...a) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: () => void) => {
    listeners.set(name, cb);
    return unlisten;
  },
}));
vi.mock("./invokeLogged", () => ({ invoke: (...a: unknown[]) => logged(...a) }));
vi.mock("./tauriEnv", () => ({ isTauriEnv: () => true, safeUnlisten: (f: () => unknown) => f() }));
vi.mock("./platform", () => ({ isMobile: () => false }));

const { DUALSENSE_START_WAIT_MS, findDualSenseAtStart, nativePadStats, onDualSenseSeen } = await import("./dualSense");

const NONE = { connected: false, usb: false, haptics: false };
const USB = { connected: true, usb: true, haptics: true };

/** A clock the sleeps move, so the wait is measured without waiting. */
function clock() {
  let t = 0;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
  };
}

beforeEach(() => {
  raw.mockReset();
  logged.mockReset();
  unlisten.mockReset();
  listeners.clear();
});

describe("findDualSenseAtStart", () => {
  it("takes a DualSense found at the first look, with no wait", async () => {
    logged.mockResolvedValue(USB);
    const c = clock();
    const got = await findDualSenseAtStart(() => true, c);
    expect(got.info).toEqual(USB);
    expect(got.line).toBe("controller effects: DualSense mode (USB, haptics on its audio device)");
    expect(logged).toHaveBeenCalledTimes(1);
    expect(c.sleeps).toEqual([]);
  });

  it("does not hold up a start with no DualSense in sight", async () => {
    logged.mockResolvedValue(NONE);
    const c = clock();
    const got = await findDualSenseAtStart(() => false, c);
    expect(got.info).toBeNull();
    expect(got.line).toBe("controller effects: no DualSense mode, none attached");
    expect(logged).toHaveBeenCalledTimes(1);
    expect(c.sleeps).toEqual([]);
  });

  it("looks again for a DualSense the page sees and the first look missed", async () => {
    logged.mockResolvedValueOnce(NONE).mockResolvedValueOnce(NONE).mockResolvedValue({ ...USB, usb: false, haptics: false });
    const c = clock();
    const got = await findDualSenseAtStart(() => true, c);
    expect(got.info?.connected).toBe(true);
    expect(logged).toHaveBeenCalledTimes(3);
    expect(got.line).toBe("controller effects: DualSense mode (Bluetooth, haptics as rumble) after 3 looks in 500 ms");
  });

  it("gives up after the wait, and says why in the log line", async () => {
    logged.mockResolvedValue(NONE);
    const c = clock();
    const got = await findDualSenseAtStart(() => true, c);
    expect(got.info).toBeNull();
    expect(c.now()).toBe(DUALSENSE_START_WAIT_MS);
    expect(got.line).toBe(`controller effects: no DualSense mode, none attached after 9 looks in ${DUALSENSE_START_WAIT_MS} ms`);
  });

  it("does not wait for one this computer will not open, or when the look itself fails", async () => {
    const c = clock();
    logged.mockResolvedValue({ connected: true, usb: true, haptics: false, blocked: true });
    expect((await findDualSenseAtStart(() => true, c)).line).toBe(
      "controller effects: no DualSense mode, this computer does not let the app open it",
    );
    logged.mockRejectedValue(new Error("no"));
    expect((await findDualSenseAtStart(() => true, c)).line).toBe("controller effects: no DualSense mode, the look failed");
    expect(c.sleeps).toEqual([]);
  });
});

describe("the app's reader", () => {
  it("tells the page each time it opens a DualSense, until stopped", async () => {
    const seen = vi.fn();
    const stop = await onDualSenseSeen(seen);
    listeners.get("pad-dualsense-seen")?.();
    expect(seen).toHaveBeenCalledTimes(1);
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("hands over its counts, or nothing when it cannot be asked", async () => {
    raw.mockResolvedValue({ pad_opens: 6, pad_lost: 5 });
    expect(await nativePadStats()).toEqual({ pad_opens: 6, pad_lost: 5 });
    expect(raw).toHaveBeenCalledWith("pad_dualsense_stats");
    raw.mockRejectedValue(new Error("no"));
    expect(await nativePadStats()).toBeNull();
  });
});
