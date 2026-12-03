import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ items: new Map<string, string>() }));
vi.mock("../../lib/safeStorage", async (orig) => ({
  ...(await orig<typeof import("../../lib/safeStorage")>()),
  safeGetItem: (k: string) => disk.items.get(k) ?? null,
  safeSetItem: (k: string, v: string) => void disk.items.set(k, v),
}));

import type { NpState, ReadinessSlot } from "../../api/ps5";
import {
  clearSignInMark,
  keepSignInMark,
  npSignedIn,
  signInFacts,
  signInMark,
  signInPhase,
  type SignInMark,
} from "./signInMark";

// The console of #971: its first user in account 1, the new user in account 2.
const FIRST = 0x13eceadc;
const NEW = 0x13eceae5;
const MARK: SignInMark = { uid: NEW, slot: 2, name: "User1", bootSec: 1_795_882_000 };
const slot = (n: number, uid: number): ReadinessSlot => ({ slot: n, uid, acct: 0, np: 0, lf: 0, us: 0, sf: -1, oid: 0 });

describe("the offline sign-in this app last ran (#971)", () => {
  beforeEach(() => disk.items.clear());

  it("is kept per console, whatever port its address was written with", () => {
    keepSignInMark("192.0.2.10:9114", MARK);
    expect(signInMark("192.0.2.10")).toEqual(MARK);
    expect(signInMark("192.0.2.11")).toBeNull();
    // Nothing kept for no user.
    keepSignInMark("192.0.2.12", { ...MARK, uid: 0 });
    expect(signInMark("192.0.2.12")).toBeNull();
    clearSignInMark("192.0.2.10:9021");
    expect(signInMark("192.0.2.10")).toBeNull();
  });

  it("reads a broken or older entry as nothing, never a throw", () => {
    disk.items.set("ps5upload.np_signin_runs.v1", "{not json");
    expect(signInMark("192.0.2.10")).toBeNull();
    disk.items.set("ps5upload.np_signin_runs.v1", JSON.stringify({ "192.0.2.10": { uid: NEW, bootSec: "x" } }));
    expect(signInMark("192.0.2.10")).toEqual({ uid: NEW, slot: 0, name: "", bootSec: null });
  });

  it("keeps which np-fake-signin was sent and where it came from, for the check after the restart", () => {
    keepSignInMark("192.0.2.10", { ...MARK, version: "v1.4", from: "project" });
    expect(signInMark("192.0.2.10")).toMatchObject({ version: "v1.4", from: "project" });
    keepSignInMark("192.0.2.10", { ...MARK, version: null, from: "file" });
    const m = signInMark("192.0.2.10");
    expect(m?.from).toBe("file");
    expect(m?.version).toBeUndefined();
    disk.items.set("ps5upload.np_signin_runs.v1", JSON.stringify({ "192.0.2.10": { uid: NEW, from: "elsewhere" } }));
    expect(signInMark("192.0.2.10")?.from).toBeUndefined();
  });

  it("waits for a restart while the console's boot time is the one from the run", () => {
    const both = [slot(1, FIRST), slot(2, NEW)];
    expect(signInPhase(MARK, { boot_time_sec: 1_795_882_000, slots: both }, null).kind).toBe("restart");
    // A clock correction on the console moves the boot time a little: still the same boot.
    expect(signInPhase(MARK, { boot_time_sec: 1_795_882_045, slots: both }, null).kind).toBe("restart");
    // Restarted, the user still there.
    expect(signInPhase(MARK, { boot_time_sec: 1_795_882_700, slots: both }, null).kind).toBe("back");
    // No run, or nothing read yet: nothing claimed.
    expect(signInPhase(null, { boot_time_sec: 1, slots: both }, null).kind).toBe("none");
    expect(signInPhase(MARK, null, null).kind).toBe("none");
  });

  it("says the user is gone when the console is back without it (#971)", () => {
    // What the report showed after every restart: only the console's first user is left.
    const p = signInPhase(MARK, { boot_time_sec: 1_795_882_700, slots: [slot(1, FIRST)] }, null);
    expect(p).toEqual({ kind: "gone", mark: MARK });
    // An older helper sends no registry list: the users it lists say so.
    const users = (uids: number[]) => ({ users: uids.map((uid) => ({ uid, uid_hex: "", username: "" })) });
    expect(signInPhase(MARK, {}, users([FIRST])).kind).toBe("gone");
    expect(signInPhase(MARK, {}, users([FIRST, NEW])).kind).toBe("back");
    // A list that is empty or unread calls nobody gone.
    expect(signInPhase(MARK, { slots: [] }, null).kind).toBe("back");
    expect(signInPhase(MARK, {}, users([])).kind).toBe("back");
  });

  it("does not hold the step back when the boot time can't be read (an older helper)", () => {
    const both = [slot(1, FIRST), slot(2, NEW)];
    expect(signInPhase({ ...MARK, bootSec: null }, { boot_time_sec: 1_795_882_000, slots: both }, null).kind).toBe("back");
    expect(signInPhase(MARK, { boot_time_sec: 0, slots: both }, null).kind).toBe("back");
    expect(signInPhase(MARK, { slots: both }, null).kind).toBe("back");
  });

  it("reads the sign-in back as an online ID and its auth file, and says what is there", () => {
    const np: NpState = {
      ok: true,
      slot: 2,
      uid: NEW,
      backup: true,
      backup_slot: 2,
      online_id: "User1",
      dob: "1983-04-12",
      auth_dat: true,
      config_dat: true,
      sub_account: 2,
      offline_adult: 0,
      age: 38,
      login_flag: 0x1002,
    };
    expect(npSignedIn(np)).toBe(true);
    expect(npSignedIn({ ...np, auth_dat: false })).toBe(false);
    expect(npSignedIn({ ...np, online_id: "  " })).toBe(false);
    expect(npSignedIn(null)).toBe(false);
    const facts = signInFacts({ ...np, auth_dat: false }, { boot_time_sec: 1_795_882_000 });
    expect(facts).toBe(
      "slot=2 uid=0x13eceae5 online_id=yes auth.dat=no config.dat=yes np_sub_account=2 login_flag=0x1002 boot=1795882000",
    );
    // Never the online ID itself.
    expect(facts).not.toContain("User1");
    expect(signInFacts(null, null)).toBe("sign-in state=unread");
  });
});
