import { describe, expect, it } from "vitest";

import { rpUserLabel, rpUserOption } from "./PairedUsers";

const tr = ((_k: string, _v: Record<string, unknown> | undefined, fallback: string) => fallback) as never;

// Fake keys and made-up account ids, never a real pairing.
const ALICE = { account_id: "AQIDBAUGBwg=", name: "Alice", wake_regist_key: "31613262336334640000000000000000", wake_rp_key: "ffeeddccbbaa99887766554433221100" }; // gitleaks:allow (made-up test value)
const BOB = { account_id: "/+7dzLuqmYg=", name: "Bob", wake_regist_key: "35653666376138620000000000000000", wake_rp_key: "00112233445566778899aabbccddeeff" }; // gitleaks:allow (made-up test value)

describe("how a paired user is named (#1009)", () => {
  it("says in the Play as list when the user is no longer on the PS5", () => {
    expect(rpUserOption(BOB, 1, tr, { state: "gone" })).toBe("Bob (not on this PS5)");
    expect(rpUserOption(ALICE, 0, tr, { state: "unknown" })).toBe("Alice");
    expect(rpUserOption({ ...BOB, name: "" }, 1, tr)).toBe("User 2");
  });

  it("uses the console's name for the user now, over the one kept at pairing", () => {
    expect(rpUserLabel(ALICE, 0, tr, { state: "here", uid: 0x10000001, name: "Alice2" })).toBe("Alice2");
    expect(rpUserLabel(ALICE, 0, tr, { state: "here", uid: 0x10000001, name: null })).toBe("Alice");
  });
});
