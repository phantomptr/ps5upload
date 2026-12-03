import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-router", () => ({ useNavigate: () => () => {} }));
vi.mock("../../../components/SendHelperButton", () => ({
  SendHelperButton: () => <button data-testid="send-helper" />,
}));

import { signInCheck, type SignInCheckInput } from "../../Accounts/signInCheck";
import type { SignInMark } from "../../Accounts/signInMark";
import { SignInCheckPanel } from "./SignInCheckPanel";

const UID = 0x10000000;
const MARK: SignInMark = { uid: UID, slot: 1, name: "Alice", bootSec: 1000, version: "v1.4", from: "project" };
const np = (on: boolean) => ({
  ok: true,
  slot: 1,
  uid: UID,
  backup: true,
  backup_slot: 1,
  online_id: on ? "alice_ps" : "",
  dob: "",
  auth_dat: on,
  config_dat: on,
  sub_account: 0,
  offline_adult: 1,
  age: 30,
  login_flag: 1,
});

function panel(over: Partial<SignInCheckInput>, now = "Alice"): string {
  const i: SignInCheckInput = {
    mark: MARK,
    connected: true,
    phase: { kind: "back", mark: MARK },
    readiness: { kind: "ready", username: "Alice", slot: 1 },
    targetUid: UID,
    np: np(false),
    ...over,
  };
  return renderToStaticMarkup(
    <SignInCheckPanel check={signInCheck(i)} mark={i.mark} now={now} onOpen={() => {}} />,
  );
}

const likely = (html: string) => html.match(/data-cause="([a-z_]+)"/)?.[1];

describe("Play › Set up after the restart (#990)", () => {
  it("helper not back: says to run the jailbreak and send the helper, with the button", () => {
    const html = panel({ connected: false, phase: { kind: "none" }, np: null });
    expect(likely(html)).toBe("helper_away");
    expect(html).toContain("run your jailbreak on the PS5, then send the helper again");
    expect(html).toContain('data-testid="send-helper"');
  });

  it("not restarted yet: says to restart", () => {
    const html = panel({ phase: { kind: "restart", mark: MARK } });
    expect(likely(html)).toBe("not_restarted");
    expect(html).toContain("only uses it after a restart");
  });

  it("another user signed in: names both", () => {
    const html = panel({ readiness: { kind: "ready", username: "Bob", slot: 2 }, targetUid: 0x10000001 }, "Bob");
    expect(likely(html)).toBe("other_user");
    expect(html).toContain("Bob is signed in on the PS5, but the sign-in was run for Alice");
  });

  it("no account with the user's name: says np-fake-signin finds it by name", () => {
    const html = panel({ readiness: { kind: "no_slot", username: "alice2" }, np: null }, "alice2");
    expect(likely(html)).toBe("no_slot");
    expect(html).toContain("No account on the PS5 is named alice2");
  });

  it("account ID gone: points to step 3", () => {
    const html = panel({ readiness: { kind: "not_activated", username: "Alice", slot: 1 } });
    expect(likely(html)).toBe("not_activated");
    expect(html).toContain("Open step 3");
    expect(html).toContain("Open the account ID step");
  });

  it("an old version: names it, then the general advice under Also check", () => {
    const html = panel({ mark: { ...MARK, version: "v1.1" } });
    expect(likely(html)).toBe("old_version");
    expect(html).toContain("np-fake-signin v1.1 was sent, and the PS5 needs 1.4 or later");
    expect(html).toContain('data-testid="play-setup-signin-more"');
    expect(html).toContain('data-testid="play-setup-open-signin"');
  });

  it("a picked file: suggests the project's build", () => {
    const html = panel({ mark: { ...MARK, version: null, from: "file" } });
    expect(likely(html)).toBe("file_version");
  });

  it("nothing found wrong, still not signed in: the PS5 did not keep it", () => {
    const html = panel({});
    expect(likely(html)).toBe("not_kept");
    expect(html).toContain("it no longer holds the sign-in for Alice");
  });

  it("gone once the PS5 shows the account signed in", () => {
    expect(panel({ np: np(true) })).toBe("");
  });
});
