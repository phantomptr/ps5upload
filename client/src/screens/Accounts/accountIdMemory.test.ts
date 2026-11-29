import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ items: new Map<string, string>() }));
vi.mock("../../lib/safeStorage", async (orig) => ({
  ...(await orig<typeof import("../../lib/safeStorage")>()),
  safeGetItem: (k: string) => disk.items.get(k) ?? null,
  safeSetItem: (k: string, v: string) => void disk.items.set(k, v),
}));

import {
  forgetAccountId,
  idChangeOutcome,
  keepAccountId,
  keptAccountId,
  keptIdLost,
  keptUsersGone,
  sameAccountId,
} from "./accountIdMemory";

describe("account IDs this app set (#971)", () => {
  beforeEach(() => disk.items.clear());

  it("keeps the ID per console and user", () => {
    keepAccountId("192.0.2.10", 0x10000001, "0xab12", "Ava");
    expect(keptAccountId("192.0.2.10", 0x10000001)).toEqual({ id: "0xab12", name: "Ava" });
    expect(keptAccountId("192.0.2.11", 0x10000001)).toBeNull();
    expect(keptAccountId("192.0.2.10", 0x10000002)).toBeNull();
    // Nothing kept for no user or a bad ID.
    keepAccountId("192.0.2.10", 0, "0x1", "x");
    keepAccountId("192.0.2.10", 5, "nope", "x");
    expect(keptAccountId("192.0.2.10", 5)).toBeNull();
  });

  it("one console whatever port its address was written with", () => {
    // Accounts keeps it under the helper's address; Play › Set up asks with the host as typed.
    keepAccountId("192.0.2.10", 0x10000001, "0xab12", "Ava");
    expect(keptAccountId("192.0.2.10:9021", 0x10000001)).toEqual({ id: "0xab12", name: "Ava" });
    keepAccountId("192.0.2.12:9114", 7, "0xcd", "Bo");
    expect(keptAccountId("192.0.2.12", 7)).toEqual({ id: "0xcd", name: "Bo" });
  });

  it("survives storage it cannot read", () => {
    disk.items.set("ps5upload.account_ids.v1", "{not json");
    expect(keptAccountId("192.0.2.10", 1)).toBeNull();
    disk.items.set("ps5upload.account_ids.v1", JSON.stringify({ "192.0.2.10|1": { id: 7 } }));
    expect(keptAccountId("192.0.2.10", 1)).toBeNull();
  });

  it("compares the 8 bytes, not the spelling", () => {
    expect(sameAccountId("0x00000000000000ab", "0xAB")).toBe(true);
    expect(sameAccountId("0xab", "171")).toBe(true);
    expect(sameAccountId("0xab", "0xac")).toBe(false);
    // Zero and absent are both no ID.
    expect(sameAccountId("0x0000000000000000", undefined)).toBe(true);
  });

  it("says the ID is lost when the slot reads none or another one", () => {
    const kept = { id: "0xab12", name: "Ava" };
    expect(keptIdLost(kept, "0x0000000000000000")).toBe(true);
    expect(keptIdLost(kept, undefined)).toBe(true);
    expect(keptIdLost(kept, "0x000000000000ab12")).toBe(false);
    expect(keptIdLost(null, "0x0")).toBe(false);
  });
});

describe("what the PS5 holds right after an account ID change (#971)", () => {
  const WANT = "0x00000000000000ab";
  const users = [{ uid: 0x10000001 }, { uid: 0x10000002 }];
  const slots = [
    { slot: 1, id: "0x0000000000000001" },
    { slot: 2, id: WANT },
  ];

  it("fine: the user is listed and the account reads the ID asked for", () => {
    expect(idChangeOutcome(WANT, "0xAB", { slot: 2, uid: 0x10000002 }, { users, slots })).toEqual({ kind: "fine" });
    // A slot with no user of its own: only the ID is looked at.
    expect(idChangeOutcome(WANT, WANT, { slot: 2 }, { users, slots })).toEqual({ kind: "fine" });
  });

  it("user gone: the console no longer lists the user the ID was set for", () => {
    const after = { users: [{ uid: 0x10000001 }], slots };
    expect(idChangeOutcome(WANT, WANT, { slot: 2, uid: 0x10000002 }, after)).toEqual({ kind: "user_gone" });
    // Gone says more than "another ID", so it wins when both are true.
    expect(idChangeOutcome(WANT, "0x0", { slot: 2, uid: 0x10000002 }, after)).toEqual({ kind: "user_gone" });
  });

  it("ID did not stick: the helper's answer or the later read holds another ID", () => {
    expect(idChangeOutcome(WANT, "0x0", { slot: 2, uid: 0x10000002 }, { users, slots })).toEqual({
      kind: "id_not_kept",
      got: "0x0",
    });
    const reset = [slots[0], { slot: 2, id: "0x0000000000000000" }];
    expect(idChangeOutcome(WANT, WANT, { slot: 2, uid: 0x10000002 }, { users, slots: reset })).toEqual({
      kind: "id_not_kept",
      got: "0x0000000000000000",
    });
  });

  it("claims nothing from a read that failed or came back empty", () => {
    expect(idChangeOutcome(WANT, WANT, { slot: 2, uid: 0x10000002 }, null)).toEqual({ kind: "fine" });
    expect(idChangeOutcome(WANT, WANT, { slot: 2, uid: 0x10000002 }, { users: [], slots })).toEqual({ kind: "fine" });
    expect(idChangeOutcome(WANT, WANT, { slot: 2, uid: 0x10000002 }, { users, slots: [] })).toEqual({ kind: "fine" });
    expect(idChangeOutcome(WANT, "0x1", { slot: 2 }, null)).toEqual({ kind: "id_not_kept", got: "0x1" });
  });
});

describe("users this app set an ID for that the PS5 no longer lists (#971)", () => {
  beforeEach(() => disk.items.clear());

  it("names them per console, and nobody on an empty list", () => {
    keepAccountId("192.0.2.10", 0x10000001, "0xab12", "Ava");
    keepAccountId("192.0.2.10:9114", 0x10000002, "0xcd", "Bo");
    keepAccountId("192.0.2.11", 0x10000003, "0xef", "Cy");
    expect(keptUsersGone("192.0.2.10", [0x10000001, 0x10000002])).toEqual([]);
    expect(keptUsersGone("192.0.2.10:9021", [0x10000001])).toEqual([{ uid: 0x10000002, id: "0xcd", name: "Bo" }]);
    expect(keptUsersGone("192.0.2.10", [])).toEqual([]);
    expect(keptUsersGone("", [1])).toEqual([]);
  });

  it("forgets one when asked", () => {
    keepAccountId("192.0.2.10", 0x10000002, "0xcd", "Bo");
    forgetAccountId("192.0.2.10:9114", 0x10000002);
    expect(keptUsersGone("192.0.2.10", [0x10000001])).toEqual([]);
    expect(keptAccountId("192.0.2.10", 0x10000002)).toBeNull();
    forgetAccountId("192.0.2.10", 0x10000002);
  });
});
