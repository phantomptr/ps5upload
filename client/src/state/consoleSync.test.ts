import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as api from "../api/consoleSync";
import { parseConsoleSync, parseLeaseCheck, SyncRouteMissing } from "../api/consoleSync";
import type { LeaseTr } from "../lib/consoleLeases";
import * as transfers from "../lib/ps5Transfers";
import {
  consoleChangeRefusal,
  readConsoleSync,
  resetConsoleSyncState,
  SYNC_UNSUPPORTED_RETRY_MS,
  useConsoleSyncStore,
} from "./consoleSync";

const HOST = "192.0.2.100";
const words: LeaseTr = (k, v) => `${k}:${v.device ?? ""}:${v.name ?? ""}`;

const snap = (over: Partial<api.ConsoleSyncSnapshot> = {}): api.ConsoleSyncSnapshot => ({
  supported: true,
  known: true,
  leases: [],
  rev: 1,
  titlesRev: 0,
  ...over,
});

beforeEach(() => resetConsoleSyncState());
afterEach(() => vi.restoreAllMocks());

describe("readConsoleSync", () => {
  it("keeps the leases the engine has for that console", async () => {
    const lease = parseConsoleSync({ leases: [{ key: "slot:install", device: "console", id: 4 }] }).leases[0];
    vi.spyOn(api, "fetchConsoleSync").mockResolvedValue(snap({ leases: [lease] }));
    await readConsoleSync(HOST);
    expect(useConsoleSyncStore.getState().byHost[HOST].leases).toEqual([lease]);
  });

  it("backs off from a helper or an engine without leases, then asks again", async () => {
    const f = vi.spyOn(api, "fetchConsoleSync").mockResolvedValue(snap({ supported: false }));
    let now = 1000;
    await readConsoleSync(HOST, () => now);
    await readConsoleSync(HOST, () => now);
    expect(f).toHaveBeenCalledTimes(1);
    now += SYNC_UNSUPPORTED_RETRY_MS + 1;
    f.mockRejectedValue(new SyncRouteMissing());
    await readConsoleSync(HOST, () => now);
    await readConsoleSync(HOST, () => now);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("does not start following a console in the middle of a transfer to it", async () => {
    vi.spyOn(transfers, "transferScreenBusy").mockReturnValue(true);
    const f = vi.spyOn(api, "fetchConsoleSync");
    await readConsoleSync(HOST);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("consoleChangeRefusal", () => {
  it("names who is in the way, with the item the user picked", async () => {
    vi.spyOn(api, "checkConsoleLeases").mockResolvedValue(
      parseLeaseCheck({
        supported: true,
        free: false,
        conflict: { token: "path_writing", key: "path:/data/games/X/sub", device: "aa", device_name: "Phone", label: "", message: "" },
      }),
    );
    expect(await consoleChangeRefusal(HOST, ["/data/games/X"], words)).toBe("cw_lease_path_writing:Phone:X");
  });

  it("goes ahead when free, on an old helper, or when the check fails", async () => {
    const c = vi.spyOn(api, "checkConsoleLeases").mockResolvedValue(parseLeaseCheck({ supported: true, free: true }));
    expect(await consoleChangeRefusal(HOST, ["/a"], words)).toBeNull();
    c.mockResolvedValue(parseLeaseCheck({ supported: false, free: true }));
    expect(await consoleChangeRefusal(HOST, ["/a"], words)).toBeNull();
    c.mockRejectedValue(new Error("engine away"));
    expect(await consoleChangeRefusal(HOST, ["/a"], words)).toBeNull();
  });

  it("asks at most 16 keys at a time", async () => {
    const c = vi.spyOn(api, "checkConsoleLeases").mockResolvedValue(parseLeaseCheck({ supported: true, free: true }));
    await consoleChangeRefusal(HOST, Array.from({ length: 20 }, (_, i) => `/f${i}`), words);
    expect(c.mock.calls.map((x) => x[1].length)).toEqual([16, 4]);
  });
});
