import { describe, expect, it } from "vitest";

import type { ProfileSlot, ProfileUser } from "../../api/ps5";
import { userSlots, withActivation } from "./userSlots";

const user = (uid: number, username: string): ProfileUser => ({ uid, uid_hex: `0x${uid.toString(16)}`, username });
const slot = (n: number, name: string): ProfileSlot => ({
  slot: n,
  name,
  type: "np",
  flags: 0,
  id: "0x1",
  activated: true,
  offline_activated: false,
});

describe("userSlots", () => {
  it("pairs each user with the slot carrying their name", () => {
    const m = userSlots([user(1, "alice"), user(2, "bob")], [slot(1, "bob"), slot(2, "alice")]);
    expect(m.get(1)?.slot).toBe(2);
    expect(m.get(2)?.slot).toBe(1);
  });

  it("pairs a lone user with the lone named slot", () => {
    const m = userSlots([user(1, "")], [slot(1, "alice"), slot(2, "")]);
    expect(m.get(1)?.slot).toBe(1);
  });

  it("leaves a user without a matching slot unpaired", () => {
    const m = userSlots([user(1, "alice"), user(2, "bob")], [slot(1, "carol")]);
    expect(m.size).toBe(0);
  });
});

describe("withActivation", () => {
  const info = (users: ProfileUser[], slots: ProfileSlot[]) => ({ ok: true, uid: 1, uid_hex: "0x1", username: "", users, slots });
  const of = (users: ProfileUser[], slots: ProfileSlot[]) => withActivation(info(users, slots)).users.map((u) => u.activated);

  it("says who is activated: an account ID and the console's own word for it", () => {
    const off = { ...slot(2, "bob"), id: "0x0000000000000000", activated: false };
    expect(of([user(1, "alice"), user(2, "bob")], [slot(1, "alice"), off])).toEqual([true, false]);
    expect(of([user(1, "alice")], [{ ...slot(1, "alice"), id: "0x0000000000000000" }])).toEqual([false]);
  });

  it("says nothing for a user no slot goes with, or a name carried twice", () => {
    const off = { ...slot(2, "bob"), id: "0x0", activated: false };
    expect(of([user(1, "alice"), user(2, "bob")], [off])).toEqual([undefined, false]);
    expect(of([user(1, "bob"), user(2, "bob")], [off, slot(3, "carol")])).toEqual([undefined, undefined]);
    expect(of([user(1, "bob"), user(2, "carol")], [off, slot(3, "bob")])).toEqual([undefined, undefined]);
    // an old helper's answer without the slots
    const old = { ok: true, users: [user(1, "bob")] } as unknown as ReturnType<typeof info>;
    expect(withActivation(old)).toBe(old);
  });
});
