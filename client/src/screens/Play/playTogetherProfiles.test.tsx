import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../test-utils/storage";
import { askLine, canSwitchToH264, codecWarningText, JoinAsks, PlayTogetherPanel } from "./PlayTogether";
import { joinApi, readJoinState, readProfiles } from "./playTogetherState";

// Who plays as which user: what the engine says (join.rs snapshot / state_json / profiles), field for field.
const engine = {
  open: true,
  console: "192.168.1.100",
  invite: { key: "0f".repeat(16), code: "4821", url: "http://192.168.1.9:19113/join#i=0f", urls: [], expires_in_s: 1800 },
  guests: [
    { id: 5, name: "Ann", player: 2, state: "playing", connected: true, plays_as: { id: 8192, name: "Guest 1" }, seat_note: null },
    { id: 6, name: "Ben", player: 3, state: "picking_user", connected: true, plays_as: null, seat_note: "signed_out" },
    { id: 7, name: "Cy", player: 4, state: "picking_user", connected: true, plays_as: null, seat_note: "failed" },
  ],
  pending: [{ id: 11, name: "Dee", state: "asking" }],
  settings: { block_system_buttons: true, max_players: 3, stream_seat: false },
  seat_next: false,
  next_profile: { player: 2, id: 8192, name: "Guest 1" },
  guest_profiles: [{ player: 2, user: 8192, name: "Guest 1", owner: false }],
};

afterEach(() => vi.unstubAllGlobals());

describe("who plays as which PS5 user: the host's panel", () => {
  it("reads who plays as which user, why one wasn't used, a signed-out one and last time's", () => {
    const s = readJoinState(engine);
    expect(s.guests.map((g) => [g.name, g.playsAs, g.playsAsId, g.seatNote])).toEqual([
      ["Ann", "Guest 1", 8192, null],
      ["Ben", null, null, "signed_out"],
      ["Cy", null, null, "failed"],
    ]);
    // An older engine's next_profile still reads (this engine sends none).
    expect(s.nextProfile).toEqual({ player: 2, name: "Guest 1" });
    const old = readJoinState({ ...engine, next_profile: undefined, guests: [{ id: 1, player: 2 }] });
    expect(old.nextProfile).toBeNull();
    expect(old.guests[0]).toMatchObject({ playsAs: null, seatNote: null, userGone: false, lastUser: null });
    const back = readJoinState({
      ...engine,
      guests: [{ id: 3, name: "Bo", player: 2, state: "playing", plays_as: { id: 8192, name: "Guest 1" }, user_gone: true, last_user: { id: 8192, name: "Guest 1" } }],
    });
    expect(back.guests[0]).toMatchObject({ userGone: true, lastUser: { id: 8192, name: "Guest 1" } });
  });

  it("a seated player's card says who they play as; one waiting is asked about by name", () => {
    installWindowStub();
    const out = renderToStaticMarkup(
      <PlayTogetherPanel addr="192.168.1.100" state={readJoinState(engine)} onState={() => {}} onClose={() => {}} onPhones={() => {}} />,
    );
    expect(out).toMatch(/data-testid="pt-player-plays-as">Ann plays as Guest 1\.</);
    const waiting = readJoinState({
      ...engine,
      guests: [{ id: 9, name: "Eve", player: 2, state: "picking_user", connected: true, wait_profile: true, wait_why: "none", client_kind: "ps5" }],
    });
    expect(waiting.guests[0].waitProfile).toBe(true);
    const w = renderToStaticMarkup(
      <PlayTogetherPanel addr="192.168.1.100" state={waiting} onState={() => {}} onClose={() => {}} onPhones={() => {}} />,
    );
    expect(w).toContain("Eve joined. Choose which PS5 user Eve plays as:");
    expect(w).toContain('data-testid="pt-player-device">on a PS5<');
    expect(w).toMatch(/data-testid="pt-player-status">Waiting</);
    expect(w).not.toContain("Picking a user on the TV");
    expect(w).not.toContain("pt-player-let-pick");
    // No notice about picking on the TV any more (players pick Quick Play).
    expect(w).not.toContain('data-testid="pt-tv-pick-off"');
  });

  it("the Allow prompt over the picture names an older engine's profile, not when the stream's controller is next", () => {
    const asks = [{ id: 11, name: "Dee" }];
    const withProfile = renderToStaticMarkup(<JoinAsks addr="c" asks={asks} nextProfile="Guest 1" />);
    expect(withProfile).toContain("If you allow Dee, they play as Guest 1.");
    const seat = renderToStaticMarkup(<JoinAsks addr="c" asks={asks} seatNext nextProfile="Guest 1" />);
    expect(seat).not.toContain('data-testid="pt-ask-profile"');
    expect(renderToStaticMarkup(<JoinAsks addr="c" asks={asks} />)).not.toContain("pt-ask-profile");
  });

  it("the Allow prompt offers It's me for the host's own device, and Let all in for a PS5's group", () => {
    const room = { source: null, passwordOk: null, tag: null, rttHint: null, group: null, own: false, friend: null, likeFriend: null, role: "player" as const, kind: null, canWatch: false };
    const own = renderToStaticMarkup(<JoinAsks addr="c" asks={[{ id: 11, name: "Sam", room: { ...room, own: true } }]} />);
    expect(own).toContain('data-testid="pt-allow-its-me"');
    expect(own).toContain('data-testid="pt-allow"');
    const group = renderToStaticMarkup(<JoinAsks addr="c" asks={[{ id: 12, name: "Mia", room: { ...room, group: 2 } }]} />);
    expect(group).toContain('data-testid="pt-allow-group"');
    expect(group).not.toContain('data-testid="pt-allow-its-me"');
    const plain = renderToStaticMarkup(<JoinAsks addr="c" asks={[{ id: 13, name: "Dee" }]} />);
    expect(plain).not.toContain("pt-allow-its-me");
    expect(plain).not.toContain("pt-allow-group");
  });

  it("the Allow prompt starts at the top of a phone's small picture, so Allow and No stay inside it", () => {
    // 7rem down (clear of the stream bar on a computer), a wrapped prompt ran out of the bottom of
    // a phone's picture and "No" was cut off.
    const html = renderToStaticMarkup(<JoinAsks addr="c" asks={[{ id: 11, name: "Dee" }]} />);
    const cls = (html.match(/class="([^"]*)" data-testid="pt-ask"/)?.[1] ?? "").split(" ");
    expect(cls).toEqual(expect.arrayContaining(["top-28", "phone:top-2", "phone:max-w-[calc(100%-1rem)]", "flex-wrap"]));
  });
});

describe("the PS5's users and giving one to a player", () => {
  const profiles = {
    users: [
      { id: 268435458, name: "Me", foreground: true },
      { id: 8192, name: "Guest 1", foreground: false },
      { id: 0, name: "nobody", foreground: false },
      { id: 4294967295, name: "nobody either", foreground: false },
    ],
    seats: [
      { player: 2, user: 8192, name: "Guest 1", owner: false },
      { player: 9, user: 1, name: "odd", owner: false },
    ],
    companion: "running",
    host_user: { id: 268435458, name: "Me" },
  };

  it("reads the signed-in users (never 0 or the PS5's 'nobody'), the players' and the host's own", () => {
    const p = readProfiles(profiles);
    expect(p.users.map((u) => [u.id, u.foreground])).toEqual([
      [268435458, true],
      [8192, false],
    ]);
    expect(p.seats).toEqual([{ player: 2, user: 8192, name: "Guest 1", owner: false }]);
    expect(p.companion).toBe("running");
    expect(p.hostUser).toEqual({ id: 268435458, name: "Me" });
    expect(readProfiles(null)).toEqual({ users: [], seats: [], companion: null, hostUser: null });
  });

  it("gives one player a user, and says why the engine refused", async () => {
    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push([url, init?.body ? JSON.parse(String(init.body)) : null]);
        if (url.includes("/api/join/assign")) return new Response(JSON.stringify({ error: "in_use" }), { status: 409 });
        if (url.includes("/api/join/host_user")) return new Response(JSON.stringify({ error: "open" }), { status: 409 });
        if (url.includes("/api/join/profiles")) return new Response(JSON.stringify(profiles), { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    expect(await joinApi.assign("192.168.1.100", 9, 8192)).toEqual({ error: "in_use" });
    expect(calls[0][0]).toMatch(/\/api\/join\/assign$/);
    expect(calls[0][1]).toEqual({ addr: "192.168.1.100", id: 9, user: 8192 });
    expect(await joinApi.hostUser("192.168.1.100", 268435458)).toEqual({ error: "open" });
    expect(calls[1][1]).toEqual({ addr: "192.168.1.100", user: 268435458 });
    const p = await joinApi.profiles("192.168.1.100");
    expect(p?.users).toHaveLength(2);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 502 })));
    expect(await joinApi.profiles("192.168.1.100")).toBeNull();
  });
});

describe("a PS4 guest and the stream's video format (13.1.11)", () => {
  const tr = ((_k: string, _v: unknown, fallback: string) => fallback) as Parameters<typeof codecWarningText>[0];

  it("reads a PS4 from the hello and names it in the ask, the chip and the warning", () => {
    installWindowStub();
    const s = readJoinState({
      ...engine,
      guests: [{ id: 5, name: "Kai", player: 2, state: "playing", connected: true, client_kind: "ps4", codec_warning: "hevc" }],
      pending: [{ id: 11, name: "Dee", client_kind: "ps4", codec_warning: "hevc" }],
    });
    expect(s.guests[0]).toMatchObject({ onPs4: true, onPs5: false, codecWarning: "hevc" });
    expect(s.asks[0]).toMatchObject({ onPs4: true, onPs5: false });
    expect(askLine(tr, s.asks[0])).toBe("Dee wants to play with you on a PS4");
    expect(codecWarningText(tr, "hevc", true)).toMatch(/^Their PS4 can't show/);
    expect(codecWarningText(tr, "hevc")).toMatch(/^Their PS5 can't show/);
    const out = renderToStaticMarkup(
      <PlayTogetherPanel addr="192.168.1.100" state={s} onState={() => {}} onClose={() => {}} onPhones={() => {}} />,
    );
    expect(out).toContain('data-testid="pt-player-ps4"');
    expect(out).toContain("On a PS4");
    expect(out).toContain("Their PS4 can&#x27;t show this stream&#x27;s video format (HEVC).");
  });

  it("Switch to H.264 shows only while this computer streams that console in another format", () => {
    const base = { stream: {}, target: { host: "192.168.1.100" }, sessionQuality: null, prefs: { codec: "auto" } };
    expect(canSwitchToH264(base, "192.168.1.100")).toBe(true);
    expect(canSwitchToH264({ ...base, stream: null }, "192.168.1.100")).toBe(false);
    expect(canSwitchToH264(base, "192.168.1.101")).toBe(false);
    expect(canSwitchToH264({ ...base, prefs: { codec: "h264" } }, "192.168.1.100")).toBe(false);
    expect(canSwitchToH264({ ...base, sessionQuality: { codec: "h264" } }, "192.168.1.100")).toBe(false);
    expect(canSwitchToH264({ ...base, prefs: { codec: "hdr" } }, "192.168.1.100")).toBe(true);
  });
});
