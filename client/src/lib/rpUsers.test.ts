import { describe, expect, it } from "vitest";

import { accountTag, chosenRpUser, rpUserPlaces, rpUsersOf, withChosen, withPairing, withoutRpUser } from "./rpUsers";

// Fake keys for tests only, never a real Remote Play pairing.
const R1 = "31613262336334640000000000000000";
const K1 = "ffeeddccbbaa99887766554433221100";
const R2 = "35653666376138620000000000000000";
const K2 = "00112233445566778899aabbccddeeff";
const R3 = "39616262636364640000000000000000";
const K3 = "0f0e0d0c0b0a09080706050403020100";

/** A console paired before 11.5: its keys, no list. */
const legacy = { wake_credential: "12345", wake_regist_key: R1, wake_rp_key: K1 };

describe("paired PS5 users", () => {
  it("reads a pairing from before the list as its one user, chosen", () => {
    const users = rpUsersOf(legacy);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ name: "", wake_regist_key: R1, wake_credential: "12345" });
    expect(chosenRpUser(legacy)).toBe(R1);
    expect(rpUsersOf(null)).toEqual([]);
    expect(rpUsersOf({ wake_regist_key: "zz", wake_rp_key: K1 })).toEqual([]);
  });

  it("adds another user's pairing, keeps the first, and chooses the new one", () => {
    const p = { ...legacy, ...withPairing(legacy, { account_id: "QUFBQUFBQUI=", name: "Bob", wake_credential: "43", wake_regist_key: R2.toUpperCase(), wake_rp_key: K2 }) };
    expect(p.rp_users?.map((u) => u.name)).toEqual(["", "Bob"]);
    expect(p.wake_regist_key).toBe(R2);
    expect(p.wake_credential).toBe("43");
    // The same account again replaces its pairing and keeps its name.
    const again = { ...p, ...withPairing(p, { account_id: "QUFBQUFBQUI=", wake_regist_key: R3, wake_rp_key: K3 }) };
    expect(again.rp_users).toHaveLength(2);
    expect(again.rp_users?.[1]).toMatchObject({ name: "Bob", wake_regist_key: R3 });
  });

  it("chooses a user by its keys, so Start and Wake use them", () => {
    const p = { ...legacy, ...withPairing(legacy, { account_id: "QUFBQUFBQUI=", name: "Bob", wake_regist_key: R2, wake_rp_key: K2 }) };
    const back = { ...p, ...withChosen(p, R1) };
    expect(back.wake_regist_key).toBe(R1);
    expect(back.wake_rp_key).toBe(K1);
    expect(back.wake_credential).toBe("12345");
    expect(back.rp_users).toHaveLength(2);
    expect(withChosen(p, R3)).toBeNull();
  });

  it("forgets one user; the chosen one gone, the next is chosen; the last gone, unpaired", () => {
    const p = { ...legacy, ...withPairing(legacy, { account_id: "QUFBQUFBQUI=", name: "Bob", wake_regist_key: R2, wake_rp_key: K2 }) };
    const keptChosen = { ...p, ...withoutRpUser(p, R1) };
    expect(keptChosen.wake_regist_key).toBe(R2);
    expect(rpUsersOf(keptChosen).map((u) => u.name)).toEqual(["Bob"]);
    const lostChosen = { ...p, ...withoutRpUser(p, R2) };
    expect(lostChosen.wake_regist_key).toBe(R1);
    const none = { ...keptChosen, ...withoutRpUser(keptChosen, R2) };
    expect(none.wake_regist_key).toBeNull();
    expect(none.wake_rp_key).toBeNull();
    expect(none.rp_users).toBeNull();
    expect(rpUsersOf(none)).toEqual([]);
  });
});

describe("where a paired user stands on the console (#1009)", () => {
  // Made-up account ids. Their tags are the helper's (payload rp_account_tag) and the engine's.
  const A = "AQIDBAUGBwg=";
  const B = "/+7dzLuqmYg=";
  const users = [
    { account_id: A, name: "Alice", wake_regist_key: R1, wake_rp_key: K1 },
    { account_id: B, name: "Bob", wake_regist_key: R2.toUpperCase(), wake_rp_key: K2 },
    { account_id: "", name: "", wake_regist_key: R3, wake_rp_key: K3 },
  ];

  it("tags an account id the way the helper does", () => {
    expect(accountTag(A)).toBe("2804678d");
    expect(accountTag(B)).toBe("c11540b5");
    expect(accountTag("AAAAAAAAAAA=")).toBeNull();
    expect(accountTag("AQID")).toBeNull();
    expect(accountTag("not base64!")).toBeNull();
    expect(accountTag(undefined)).toBeNull();
  });

  it("finds each pairing's user, names it as the console does now, and says which are gone", () => {
    const readiness = {
      slots: [
        { uid: 0x10000001, ah: "2804678d" },
        { uid: 0x10000002 },
      ],
    };
    const info = { users: [{ uid: 0x10000001, username: "Alice-renamed" }] };
    const places = rpUserPlaces(users, readiness, info);
    expect(places.get(R1)).toEqual({ state: "here", uid: 0x10000001, name: "Alice-renamed" });
    // Bob was removed from the PS5: no user there has his account any more.
    expect(places.get(R2)).toEqual({ state: "gone" });
    // A pairing that kept no account can't be placed.
    expect(places.get(R3)).toEqual({ state: "unknown" });
  });

  it("says when a paired user is on the PS5 but only someone else is signed in (#1254)", () => {
    const slots = [
      { uid: 0x10000001, ah: "2804678d" },
      { uid: 0x10000002, ah: "c11540b5" },
    ];
    const place = (foreground_uid: number, login_count: number) =>
      rpUserPlaces(users, { slots, foreground_uid, login_count }).get(R1);
    expect(place(0x10000002, 1)).toEqual({ state: "here", uid: 0x10000001, name: null, signedOut: true });
    // Both signed in, they are the one in front, or nobody is: nothing to say.
    expect(place(0x10000002, 2)).toEqual({ state: "here", uid: 0x10000001, name: null });
    expect(place(0x10000001, 1)).toEqual({ state: "here", uid: 0x10000001, name: null });
    expect(place(-1, 0)).toEqual({ state: "here", uid: 0x10000001, name: null });
  });

  it("says nothing is gone when the helper does not tag its users", () => {
    // An older helper: slots without tags, or no reading at all.
    for (const r of [{ slots: [{ uid: 0x10000001 }] }, { slots: null }, null]) {
      const places = rpUserPlaces(users, r);
      expect([...places.values()].every((p) => p.state === "unknown")).toBe(true);
    }
  });
});
