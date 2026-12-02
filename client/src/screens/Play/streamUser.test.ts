import { describe, expect, it } from "vitest";

import type { RemotePlayReadiness } from "../../api/ps5";
import { rpUsersOf } from "../../lib/rpUsers";
import type { RpUser } from "../../state/roster";
import {
  addUserStep,
  frontAccount,
  pairedAccounts,
  showSameUserHeadsUp,
  streamsAsName,
  streamUserOf,
  streamUserTarget,
} from "./streamUser";

const R1 = "11111111111111111111111111111111";
const K1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const R2 = "22222222222222222222222222222222";
const K2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MAIN = "AAAAAAAAAAE=";
const SECOND = "AAAAAAAAAAI=";

const alice: RpUser = { account_id: MAIN, name: "Alice", wake_regist_key: R1, wake_rp_key: K1 };
const bob: RpUser = { account_id: SECOND, name: "Bob", wake_regist_key: R2, wake_rp_key: K2 };

function readiness(over: Partial<RemotePlayReadiness> = {}): RemotePlayReadiness {
  return {
    fw_magic: 0,
    has_per_user: 1,
    foreground_uid: 0x10000001,
    account_uid: 0x10000001,
    account_via: "foreground",
    user_slot: 1,
    account_id_b64: MAIN,
    account_id_raw: 1,
    account_type: "np",
    service_enabled: 1,
    user_enabled: 1,
    symbols_ok: 1,
    registry_err: 0,
    fg_rc: 0,
    ...over,
  };
}

describe("the user a stream plays as (#1041)", () => {
  it("is the chosen pairing, with its name", () => {
    const p = { wake_regist_key: R2, wake_rp_key: K2, rp_users: [alice, bob] };
    expect(streamUserOf(p)?.name).toBe("Bob");
    expect(streamsAsName(p)).toBe("Bob");
    expect(streamUserTarget(p)).toEqual({ accountId: SECOND, userName: "Bob" });
  });

  it("has no label with one old pairing (no list, no name), and nothing extra to send", () => {
    const old = { wake_regist_key: R1, wake_rp_key: K1 };
    expect(streamUserOf(old)?.wake_regist_key).toBe(R1);
    expect(streamsAsName(old)).toBeNull();
    expect(streamUserTarget(old)).toEqual({});
    expect(pairedAccounts(rpUsersOf(old))).toEqual([]);
  });

  it("is nothing for a console that isn't paired", () => {
    expect(streamUserOf(null)).toBeNull();
    expect(streamsAsName({ wake_regist_key: null, wake_rp_key: null, rp_users: [alice] })).toBeNull();
    expect(streamUserTarget(undefined)).toEqual({});
  });

  it("reads a single named pairing", () => {
    const p = { wake_regist_key: R1, wake_rp_key: K1, rp_users: [{ ...alice, name: "  Alice " }] };
    expect(streamsAsName(p)).toBe("Alice");
    expect(pairedAccounts(rpUsersOf(p))).toEqual([MAIN]);
  });
});

describe("frontAccount", () => {
  it("is the account of the user in front, read for that user", () => {
    expect(frontAccount(readiness())).toBe(MAIN);
  });

  it("is nothing when nobody is in front, the helper fell back to another user, or the read failed", () => {
    expect(frontAccount(null)).toBeNull();
    expect(frontAccount(readiness({ foreground_uid: -1, account_via: "login-list" }))).toBeNull();
    expect(frontAccount(readiness({ account_uid: 0x10000002 }))).toBeNull();
    expect(frontAccount(readiness({ fg_rc: 0x80960002 }))).toBeNull();
    expect(frontAccount(readiness({ account_id_raw: 0, account_id_b64: "" }))).toBeNull();
  });

  it("works with an older helper that sends no fg_rc", () => {
    expect(frontAccount(readiness({ fg_rc: undefined }))).toBe(MAIN);
  });
});

describe("addUserStep", () => {
  const users = [alice];
  it("can't tell without a reading", () => {
    expect(addUserStep(null, users, [MAIN])).toEqual({ kind: "unknown" });
    expect(addUserStep(readiness({ fg_rc: 5 }), users, [MAIN])).toEqual({ kind: "unknown" });
  });

  it("asks to switch while an already paired user is in front", () => {
    expect(addUserStep(readiness(), users, [MAIN])).toEqual({ kind: "paired_in_front", name: "Alice" });
    expect(addUserStep(readiness(), [{ ...alice, name: "" }], [MAIN])).toEqual({ kind: "paired_in_front", name: null });
  });

  it("sees the switch to a user not paired yet", () => {
    const r = readiness({ foreground_uid: 0x10000002, account_uid: 0x10000002, account_id_b64: SECOND });
    expect(addUserStep(r, users, [MAIN])).toEqual({ kind: "new_in_front" });
  });

  it("is done once that user is paired", () => {
    const r = readiness({ foreground_uid: 0x10000002, account_uid: 0x10000002, account_id_b64: SECOND });
    expect(addUserStep(r, [alice, bob], [MAIN])).toEqual({ kind: "added", name: "Bob" });
  });

  it("says nobody, or a user with no account id, as they are", () => {
    expect(addUserStep(readiness({ foreground_uid: -1, account_via: "login-list" }), users, [MAIN])).toEqual({
      kind: "nobody",
    });
    expect(addUserStep(readiness({ account_id_raw: 0, account_id_b64: "" }), users, [MAIN])).toEqual({
      kind: "no_account",
    });
  });
});

describe("showSameUserHeadsUp", () => {
  it("shows only with the same user, the picture off here, and a room or Go live open", () => {
    expect(showSameUserHeadsUp({ sameUserInFront: true, pictureHere: false, couch: true })).toBe(true);
    expect(showSameUserHeadsUp({ sameUserInFront: false, pictureHere: false, couch: true })).toBe(false);
    expect(showSameUserHeadsUp({ sameUserInFront: true, pictureHere: true, couch: true })).toBe(false);
    expect(showSameUserHeadsUp({ sameUserInFront: true, pictureHere: false, couch: false })).toBe(false);
  });
});
