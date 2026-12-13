import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../test-utils/storage";
import { PlayAsMeView, type PlayAsMeViewProps } from "./PlayAsMe";
import { readJoinState } from "./playTogetherState";

// "Play as me": the host's private link for their own device. A plain warning before it is made,
// who is on it once it is, and End always there to press.

beforeEach(() => installWindowStub());
afterEach(() => vi.unstubAllGlobals());

const noop = () => {};
const view = (p: Partial<PlayAsMeViewProps>) =>
  renderToStaticMarkup(
    <PlayAsMeView
      link={null}
      asking={false}
      busy={false}
      failed={false}
      copied={false}
      onStart={noop}
      onMake={noop}
      onCancel={noop}
      onEnd={noop}
      onCopy={noop}
      {...p}
    />,
  );

const LINK = { url: "https://example.test/join/#room=r&k=k&me=1", works: "anywhere", opened: true, guest: null };

describe("owner_link on GET /api/join", () => {
  it("is read, and the owner's own row is never shown as a friend", () => {
    const s = readJoinState({
      open: true,
      owner_link: { ...LINK, made_s: 3, guest: { id: 9, name: "Tesla", connected: true, since_s: 40 } },
      guests: [
        { id: 9, name: "Tesla", player: 0, role: "owner", owner: true, state: "playing" },
        { id: 4, name: "Sam", player: 2, role: "player", state: "playing" },
      ],
    });
    expect(s.ownerLink).toEqual({ url: LINK.url, works: "anywhere", opened: true, guest: { id: 9, name: "Tesla", connected: true, sinceS: 40 } });
    expect(s.guests.map((g) => g.name)).toEqual(["Sam"]);
    expect(readJoinState({ open: true }).ownerLink).toBeNull();
    expect(readJoinState({ open: true, owner_link: { works: "wifi" } }).ownerLink).toBeNull();
  });
});

describe("PlayAsMeView", () => {
  it("offers its own action, apart from the invite, with no warning yet", () => {
    const out = view({});
    expect(out).toContain('data-testid="pt-owner-start"');
    expect(out).toContain("Play as me (private link)");
    expect(out).not.toContain("pt-owner-warning");
    expect(out).not.toContain("pt-owner-end");
  });

  it("says plainly what the link does before it is made", () => {
    const out = view({ asking: true });
    expect(out).toContain(
      "Whoever opens this link controls your PS5 as you, with your account. Only open it on your own devices. You can end it any time.",
    );
    expect(out).toContain('role="alertdialog"');
    expect(out).toContain('data-testid="pt-owner-make"');
    expect(out).toContain('data-testid="pt-owner-cancel"');
    expect(out).not.toContain("pt-owner-url");
  });

  it("shows who plays as the host, with End", () => {
    const out = view({ link: { ...LINK, guest: { id: 9, name: "Tesla", connected: true, sinceS: 40 } } as PlayAsMeViewProps["link"] });
    expect(out).toContain("Playing as you from Tesla");
    expect(out).toContain('data-testid="pt-owner-end"');
    expect(out).toContain(LINK.url.split("&").join("&amp;"));
    // End is never greyed out, whatever is in flight.
    expect(out).toMatch(/<button[^>]*data-testid="pt-owner-end"/);
    expect(out).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="pt-owner-end"/);
  });

  it("says whether the link was opened, and when it works on the Wi-Fi only", () => {
    expect(view({ link: { ...LINK, opened: false } as PlayAsMeViewProps["link"] })).toContain("Not opened yet.");
    const idle = view({ link: { ...LINK, works: "wifi" } as PlayAsMeViewProps["link"] });
    expect(idle).toContain("Nobody is on it right now.");
    expect(idle).toContain('data-testid="pt-owner-wifi"');
  });
});
