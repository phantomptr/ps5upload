import { describe, expect, it } from "vitest";

import type { NpState, ProfileInfo, ProfileSlot } from "../../api/ps5";
import { NP_TEMPLATE_DOB, npBackupTarget, npSignInReadiness, npStateReader, npUndo } from "./npSignIn";

function slot(over: Partial<ProfileSlot>): ProfileSlot {
  return {
    slot: 1,
    name: "Ava",
    type: "np",
    flags: 0x1002,
    id: "0x1234",
    activated: true,
    offline_activated: true,
    ...over,
  };
}

function info(over: Partial<ProfileInfo>): ProfileInfo {
  return {
    ok: true,
    uid: 0x10000000,
    uid_hex: "10000000",
    username: "Ava",
    users: [],
    slots: [slot({})],
    ...over,
  };
}

describe("npSignInReadiness", () => {
  it("is ready when the signed-in user's slot has an account id", () => {
    expect(npSignInReadiness(info({}))).toEqual({
      kind: "ready",
      username: "Ava",
      slot: 1,
    });
  });

  it("asks for offline activation when the slot's id is zero", () => {
    expect(
      npSignInReadiness(info({ slots: [slot({ id: "0x0000000000000000" })] }))
        .kind,
    ).toBe("not_activated");
    expect(
      npSignInReadiness(info({ slots: [slot({ activated: false })] })).kind,
    ).toBe("not_activated");
  });

  it("matches the slot by the signed-in user's name, as np-fake-signin does", () => {
    const r = npSignInReadiness(
      info({ slots: [slot({ slot: 1, name: "Other" }), slot({ slot: 3 })] }),
    );
    expect(r).toEqual({ kind: "ready", username: "Ava", slot: 3 });
    expect(
      npSignInReadiness(info({ slots: [slot({ name: "Other" })] })).kind,
    ).toBe("no_slot");
  });

  it("needs a signed-in user, and waits for the first read", () => {
    expect(npSignInReadiness(info({ uid: 0, username: "" })).kind).toBe(
      "no_user",
    );
    expect(npSignInReadiness(null).kind).toBe("loading");
  });
});

describe("the sign-in backup", () => {
  it("is about the foreground user and the slot with its name", () => {
    expect(npBackupTarget(info({}))).toEqual({ uid: 0x10000000, slot: 1, username: "Ava" });
  });

  it("has no target, rather than throwing, when an answer leaves fields out", () => {
    const partial = { uid: 0 } as unknown as Parameters<typeof npBackupTarget>[0];
    expect(npBackupTarget(partial)).toBeNull();
  });

  // Measured on the Pro (13.60): the helper read no foreground user (uid 0) while the one
  // local user was signed in, so Undo still has to find that user.
  it("falls back to the only local user when no foreground user is read", () => {
    const pro = info({
      uid: 0,
      username: "",
      users: [{ uid: 268435458, uid_hex: "0x10000002", username: "PhantomPtr" }],
      slots: [slot({ name: "PhantomPtr", flags: 6 })],
    });
    expect(npBackupTarget(pro)).toEqual({ uid: 268435458, slot: 1, username: "PhantomPtr" });
    expect(
      npBackupTarget({
        ...pro,
        users: [...pro.users, { uid: 7, uid_hex: "0x7", username: "Other" }],
      }),
    ).toBeNull();
  });

  it("offers Undo with a kept copy, and explains when there is none after np-fake-signin", () => {
    expect(npUndo({ backup: true, dob: NP_TEMPLATE_DOB })).toBe("restore");
    expect(npUndo({ backup: false, dob: NP_TEMPLATE_DOB })).toBe("no_backup");
    expect(npUndo({ backup: false, dob: "1990-01-01" })).toBe("none");
    expect(npUndo(null)).toBe("none");
  });
});

describe("npStateReader", () => {
  function npState(uid: number): NpState {
    return { uid } as NpState;
  }
  /** A read that answers when the test says so, in any order. */
  function deferredReads() {
    const pending = new Map<string, { resolve: (s: NpState) => void; reject: (e: unknown) => void }>();
    const read = (slot: number, uid: number, addr: string) =>
      new Promise<NpState>((resolve, reject) => pending.set(`${addr}/${slot}/${uid}`, { resolve, reject }));
    return { read, pending };
  }

  it("drops a slower earlier answer that lands after a newer one", async () => {
    const { read, pending } = deferredReads();
    const shown: (NpState | null)[] = [];
    const r = npStateReader(read, (s) => shown.push(s));
    // Console A is read, then the user switches to console B before A answers.
    const a = r.refresh({ slot: 1, uid: 0x10 }, "10.0.0.1");
    const b = r.refresh({ slot: 2, uid: 0x20 }, "10.0.0.2");
    pending.get("10.0.0.2/2/32")!.resolve(npState(0x20));
    await b;
    pending.get("10.0.0.1/1/16")!.resolve(npState(0x10));
    await a;
    expect(shown.map((s) => s?.uid)).toEqual([0x20]);
  });

  it("a failed older read does not clear the newer answer", async () => {
    const { read, pending } = deferredReads();
    const shown: (NpState | null)[] = [];
    const r = npStateReader(read, (s) => shown.push(s));
    const a = r.refresh({ slot: 1, uid: 1 }, "h");
    const b = r.refresh({ slot: 1, uid: 2 }, "h");
    pending.get("h/1/2")!.resolve(npState(2));
    await b;
    pending.get("h/1/1")!.reject(new Error("old helper"));
    await a;
    expect(shown.map((s) => s?.uid)).toEqual([2]);
  });

  it("no target clears the state and makes reads in flight stale", async () => {
    const { read, pending } = deferredReads();
    const shown: (NpState | null)[] = [];
    const r = npStateReader(read, (s) => shown.push(s));
    const a = r.refresh({ slot: 1, uid: 1 }, "h");
    await r.refresh(null, "h");
    pending.get("h/1/1")!.resolve(npState(1));
    await a;
    expect(shown).toEqual([null]);
  });

  it("a sign-in read-back applies only while it is still the newest read", async () => {
    const { read, pending } = deferredReads();
    const shown: (NpState | null)[] = [];
    const r = npStateReader(read, (s) => shown.push(s));
    // The read-back starts; the user switches user before it ends.
    const token = r.begin();
    const b = r.refresh({ slot: 2, uid: 2 }, "h");
    pending.get("h/2/2")!.resolve(npState(2));
    await b;
    expect(r.applyIfCurrent(token, npState(1))).toBe(false);
    expect(shown.map((s) => s?.uid)).toEqual([2]);
    // With nothing newer, its answer is shown.
    const t2 = r.begin();
    expect(r.applyIfCurrent(t2, npState(3))).toBe(true);
    expect(shown.map((s) => s?.uid)).toEqual([2, 3]);
  });
});
