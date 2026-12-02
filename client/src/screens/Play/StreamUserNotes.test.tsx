import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { RemotePlayReadiness } from "../../api/ps5";
import { AddUserGuide } from "./setup/AddUserGuide";
import { SameUserHeadsUp, StreamsAs } from "./StreamUserNotes";

// No DOM here (vitest runs in node): static markup, asserting on what is shown.
const html = (node: React.ReactNode) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);

const R1 = "11111111111111111111111111111111";
const K1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN = "AAAAAAAAAAE=";
const SECOND = "AAAAAAAAAAI=";

describe("Streams as (#1041)", () => {
  it("names the user, with the way to another one", () => {
    const out = html(<StreamsAs name="Alice" />);
    expect(out).toContain("Streams as");
    expect(out).toContain('data-testid="rp-streams-as-name"');
    expect(out).toContain("Alice");
    expect(out).toContain("Stream as another user…");
  });

  it("leaves the name out when the pairing has none, and keeps the way to another user", () => {
    const out = html(<StreamsAs name={null} />);
    expect(out).not.toContain("Streams as");
    expect(out).toContain('data-testid="rp-streams-as-other"');
  });
});

describe("the heads-up before the couch", () => {
  it("names the user when known, and only offers a way out (no blocking)", () => {
    const out = html(<SameUserHeadsUp name="Alice" />);
    expect(out).toContain("You&#x27;re signed in on the PS5 as Alice, the same user this stream uses.");
    expect(out).toContain('data-testid="rp-same-user-other"');
    expect(html(<SameUserHeadsUp name={null} />)).toContain("The user in use on the PS5 is the same user this stream uses.");
  });
});

describe("Add another PS5 user", () => {
  const alice = [{ account_id: MAIN, name: "Alice", wake_regist_key: R1, wake_rp_key: K1 }];
  const guide = (r: RemotePlayReadiness | null, connected = true) =>
    html(
      <AddUserGuide
        users={alice}
        readiness={r}
        connected={connected}
        userReady
        pairing={false}
        pairError={null}
        onPair={() => {}}
        onPin={() => {}}
        onClose={() => {}}
      />,
    );
  const front = (acct: string, uid: number): RemotePlayReadiness => ({
    fw_magic: 0,
    has_per_user: 1,
    foreground_uid: uid,
    account_uid: uid,
    account_via: "foreground",
    user_slot: 1,
    account_id_b64: acct,
    account_id_raw: 1,
    account_type: "np",
    service_enabled: 1,
    user_enabled: 1,
    symbols_ok: 1,
    registry_err: 0,
  });

  it("starts by asking to switch while the paired user is in front", () => {
    const out = guide(front(MAIN, 0x10000001));
    expect(out).toContain('data-state="paired_in_front"');
    expect(out).toContain("Alice is in use on the PS5, and is already paired. Switch to the other user.");
    expect(out).toContain('data-testid="rp-add-user-step-switch" data-done="no"');
  });

  it("ticks the first step when another user is in front", () => {
    const out = guide(front(SECOND, 0x10000002));
    expect(out).toContain('data-state="new_in_front"');
    expect(out).toContain('data-testid="rp-add-user-step-switch" data-done="yes"');
  });

  it("works without the helper: says it can't see, and pairing waits for a connection", () => {
    const out = guide(null, false);
    expect(out).toContain('data-state="unknown"');
    expect(out).toContain("This app can&#x27;t see which user is in use on the PS5.");
    expect(out).toMatch(/data-testid="rp-add-user-pair"[^>]*disabled|disabled[^>]*data-testid="rp-add-user-pair"/);
  });
});
