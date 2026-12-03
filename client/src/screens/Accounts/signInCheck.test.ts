import { describe, expect, it } from "vitest";

import type { NpState } from "../../api/ps5";
import type { NpSignInReadiness } from "./npSignIn";
import { signInCheck, type SignInCheckInput } from "./signInCheck";
import type { SignInMark, SignInPhase } from "./signInMark";

const UID = 0x10000000;
const MARK: SignInMark = { uid: UID, slot: 1, name: "Alice", bootSec: 1000, version: "v1.4", from: "project" };
const ready: NpSignInReadiness = { kind: "ready", username: "Alice", slot: 1 };
const back: SignInPhase = { kind: "back", mark: MARK };

function np(signedIn: boolean): NpState {
  return {
    ok: true,
    slot: 1,
    uid: UID,
    backup: true,
    backup_slot: 1,
    online_id: signedIn ? "alice_ps" : "",
    dob: "",
    auth_dat: signedIn,
    config_dat: signedIn,
    sub_account: 0,
    offline_adult: 1,
    age: 30,
    login_flag: signedIn ? 1 : 0,
  } as NpState;
}

const input = (over: Partial<SignInCheckInput> = {}): SignInCheckInput => ({
  mark: MARK,
  connected: true,
  phase: back,
  readiness: ready,
  targetUid: UID,
  np: np(false),
  ...over,
});

describe("after the restart, the sign-in is checked and the likely cause comes first (#990)", () => {
  it("done: restarted, the same user, signed in", () => {
    const c = signInCheck(input({ np: np(true) }));
    expect(c.done).toBe(true);
    expect(c.causes).toEqual([]);
    expect(c.rows).toEqual({ helper: true, restarted: true, user: true, account: true, signed_in: true });
  });

  it("the helper not sent again after the restart: said first, nothing else judged", () => {
    const c = signInCheck(input({ connected: false, phase: { kind: "none" }, np: null }));
    expect(c.causes).toEqual(["helper_away"]);
    expect(c.rows.helper).toBe(false);
    expect(c.rows.restarted).toBeNull();
    expect(c.rows.signed_in).toBeNull();
    expect(c.done).toBe(false);
  });

  it("not restarted yet", () => {
    const c = signInCheck(input({ phase: { kind: "restart", mark: MARK }, np: np(true) }));
    expect(c.causes).toEqual(["not_restarted"]);
    expect(c.rows.restarted).toBe(false);
    // Its files are there, but the PS5 does not use them before a restart: not done.
    expect(c.done).toBe(false);
  });

  it("nobody signed in on the PS5 after the restart", () => {
    const c = signInCheck(input({ readiness: { kind: "no_user" }, targetUid: null, np: null }));
    expect(c.causes).toEqual(["no_user"]);
    expect(c.rows.user).toBe(false);
  });

  it("another user is signed in: the state read is not about this sign-in, so no 'not kept'", () => {
    const c = signInCheck(
      input({ readiness: { kind: "ready", username: "Bob", slot: 2 }, targetUid: 0x10000001, np: np(false) }),
    );
    expect(c.causes).toEqual(["other_user"]);
    expect(c.rows.signed_in).toBeNull();
  });

  it("the account name does not match the user's (np-fake-signin looks it up by name)", () => {
    const c = signInCheck(input({ readiness: { kind: "no_slot", username: "Alice" }, np: null }));
    expect(c.causes).toEqual(["no_slot"]);
    expect(c.rows.account).toBe(false);
  });

  it("the account lost its account ID at the restart", () => {
    const c = signInCheck(input({ readiness: { kind: "not_activated", username: "Alice", slot: 1 } }));
    expect(c.causes).toEqual(["not_activated"]);
  });

  it("an old np-fake-signin was sent: the version is named before the general 'not kept'", () => {
    const c = signInCheck(input({ mark: { ...MARK, version: "v1.1" } }));
    expect(c.causes).toEqual(["old_version", "not_kept"]);
  });

  it("a picked file: its version can't be told, so sending the project's build is suggested", () => {
    const c = signInCheck(input({ mark: { ...MARK, version: null, from: "file" } }));
    expect(c.causes).toEqual(["file_version", "not_kept"]);
  });

  it("the project's current build and every fact right, still not signed in: not kept", () => {
    const c = signInCheck(input());
    expect(c.causes).toEqual(["not_kept"]);
    expect(c.rows.signed_in).toBe(false);
  });

  it("an older helper with no foreground uid: the user is matched by name", () => {
    expect(signInCheck(input({ targetUid: null, np: np(true) })).rows.user).toBe(true);
    expect(
      signInCheck(input({ targetUid: null, readiness: { kind: "ready", username: "Bob", slot: 2 } })).causes,
    ).toEqual(["other_user"]);
  });
});
