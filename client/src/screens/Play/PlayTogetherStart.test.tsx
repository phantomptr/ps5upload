import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../test-utils/storage";
import { PlayTogetherStartView, togetherStartKind, type PlayTogetherStartViewProps } from "./PlayTogetherStart";

// The page itself, with the stream and the guest side as stand-ins: which page shows, and what
// the stream panel is told.
vi.mock("./StreamPanel", () => ({
  StreamPanel: ({ together }: { together?: boolean }) => <div data-testid="stream-panel" data-together={String(!!together)} />,
}));
vi.mock("./JoinAFriend", () => ({ JoinAFriend: () => <div data-testid="join-a-friend" /> }));

const html = (el: ReactElement, at = "/") => renderToStaticMarkup(<MemoryRouter initialEntries={[at]}>{el}</MemoryRouter>);

const view = (p: Partial<PlayTogetherStartViewProps> = {}) =>
  html(
    <PlayTogetherStartView
      consoleName="Living room"
      canStart
      starting={false}
      startLabel="Start and invite"
      onStart={() => {}}
      playAs={null}
      invites="anywhere"
      {...p}
    />,
  );

afterEach(() => vi.unstubAllGlobals());

describe("Play's pages", () => {
  // With a PS5 added, Play my PS5 comes first: playWithPs5.test.tsx (the roster is read once, as
  // the store loads).
  it("no PS5 added: Play opens on Play Room › Rooms (joining and watching need no PS5)", async () => {
    installWindowStub();
    const { default: PlayScreen } = await import("./index");
    const out = html(<PlayScreen />, "/play");
    expect(out).toMatch(/role="radio" aria-checked="true"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Play Room</);
    expect(out).toMatch(/role="radio" aria-checked="true"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Rooms</);
    expect(out).toContain('data-testid="rooms-tab"');
    // The header's Set up is no nag: no progress count with nothing to set up.
    expect(out).not.toMatch(/Set up Play · \d/);
  });

  it("a join link lands on Play Room › Join with a code/link", async () => {
    installWindowStub();
    const { default: PlayScreen } = await import("./index");
    const out = html(<PlayScreen />, `/play?join=${encodeURIComponent("http://10.0.0.5:19113/join#i=00")}`);
    expect(out).toMatch(/role="radio" aria-checked="true"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Play Room</);
    expect(out).toMatch(/role="radio" aria-checked="true"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Join with a code\/link</);
    expect(out).toContain('data-testid="join-a-friend"');
    expect(out).not.toContain("stream-panel");
  });

  it("a Share link lands on the Share screen, filled in", async () => {
    installWindowStub();
    const { default: ShareScreen } = await import("../Share");
    const link = "http://10.0.0.5:19113/share#room=AbCdEfGhIjKlMnOpQrStUv";
    const out = html(<ShareScreen />, `/share?receive=${encodeURIComponent(link)}`);
    expect(out).toContain('data-testid="share-screen"');
    expect(out).toContain('data-testid="receive-panel"');
    expect(out).toContain(link.replace(/&/g, "&amp;"));
  });
});

describe("Start and invite", () => {
  it("says what it is, the console, and one button: no network to choose", () => {
    installWindowStub();
    const out = view();
    // The Play Room's words, and its create form (name, size, who can see it, password).
    expect(out).toContain("Play your PS5 games with friends");
    expect(out).toContain('data-testid="room-create"');
    expect(out).toContain('data-testid="room-vis-public"');
    expect(out).toContain('data-testid="room-password"');
    expect(out).toMatch(/data-testid="pt-start-console">.*Living room/);
    // The room comes first; Open room is the last stage's.
    expect(out).toContain('data-testid="room-setup-next"');
    expect(out).not.toContain("pt-start-invite");
    const last = view({ startAt: "check" });
    expect(last).toMatch(/<button[^>]*data-testid="pt-start-invite"[^>]*>[\s\S]*Start and invite<\/span><\/button>/);
    expect(last).not.toMatch(/<button[^>]* disabled=""[^>]*data-testid="pt-start-invite"/);
    // One link that works anywhere: its hint and the support line, no Local or Internet choice.
    expect(out).toContain('data-testid="pt-start-net-internet-hint"');
    expect(out).toContain('data-testid="pt-start-net-internet-support"');
    expect(out).not.toContain("pt-start-net-home");
    expect(out).not.toContain('data-testid="pt-start-net-internet"');
  });

  it("a console not set up: the button is greyed out", () => {
    installWindowStub();
    expect(view({ canStart: false, consoleName: null, startAt: "check" })).toMatch(/<button[^>]* disabled=""[^>]*data-testid="pt-start-invite"/);
  });

  it("an old saved Internet choice changes nothing", () => {
    installWindowStub({ "ps5upload.pt_network": "internet" });
    expect(view()).not.toContain("pt-start-net-home");
  });

  it("only on the Wi-Fi in the settings: said, with the way there", () => {
    installWindowStub();
    const off = view({ invites: "wifi" });
    expect(off).toContain('data-testid="pt-start-net-off"');
    expect(off).toContain("Invites work only on your Wi-Fi");
    expect(off).toContain("Open settings");
    expect(off).not.toContain("pt-start-net-internet-hint");
  });

  it("an engine with no internet invites, or not read yet: nothing about networks", () => {
    installWindowStub();
    for (const invites of [null, undefined]) {
      const out = view({ invites });
      expect(out).not.toContain("pt-start-net");
    }
  });

  it("starts, switches from another console, or shows the stream started elsewhere", () => {
    const base = { otherStream: false, streaming: false, elsewhere: null, host: "10.0.0.2" };
    expect(togetherStartKind(base)).toBe("start");
    expect(togetherStartKind({ ...base, otherStream: true, streaming: true })).toBe("switch");
    // Started from the API or MCP (the engine has it, this app does not show it).
    expect(togetherStartKind({ ...base, elsewhere: "10.0.0.2" })).toBe("attach");
    // Elsewhere on another console: this one starts as usual.
    expect(togetherStartKind({ ...base, elsewhere: "10.0.0.9" })).toBe("start");
  });
});
