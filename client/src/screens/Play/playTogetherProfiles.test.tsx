import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../test-utils/storage";
import { askLine, canSwitchToH264, codecWarningText, JoinAsks, PlayTogetherPanel } from "./PlayTogether";
import { joinApi, readJoinState, readProfiles, saveSeat, withSeat } from "./playTogetherState";

// "Guests play as": what the engine says (join.rs snapshot / state_json / profiles), field for field.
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

describe("Guests play as: the host's panel", () => {
  it("reads who plays as which profile, why a choice wasn't used, and the next friend's", () => {
    const s = readJoinState(engine);
    expect(s.guests.map((g) => [g.name, g.playsAs, g.seatNote])).toEqual([
      ["Ann", "Guest 1", null],
      ["Ben", null, "signed_out"],
      ["Cy", null, "failed"],
    ]);
    expect(s.nextProfile).toEqual({ player: 2, name: "Guest 1" });
    // An older engine says nothing: the TV asks every friend.
    const old = readJoinState({ ...engine, next_profile: undefined, guests: [{ id: 1, player: 2 }] });
    expect(old.nextProfile).toBeNull();
    expect(old.guests[0]).toMatchObject({ playsAs: null, seatNote: null });
    expect(readJoinState({ next_profile: { name: "X" } }).nextProfile).toBeNull();
  });

  it("player cards say the profile, or why the TV asks; the ask names the profile", () => {
    installWindowStub();
    const out = renderToStaticMarkup(
      <PlayTogetherPanel addr="192.168.1.100" state={readJoinState(engine)} onState={() => {}} onClose={() => {}} onPhones={() => {}} />,
    );
    expect(out).toMatch(/data-testid="pt-player-plays-as">Plays as Guest 1</);
    expect(out.match(/data-testid="pt-player-plays-as"/g)).toHaveLength(1);
    expect(out).toContain('data-note="signed_out"');
    expect(out).toContain("Their chosen profile isn&#x27;t signed in on the PS5, so the TV asks who they are.");
    expect(out).toContain("Their chosen profile couldn&#x27;t be used, so the TV asks who they are.");
    expect(out).toMatch(/data-testid="pt-ask-profile">If you allow Dee, they play as Guest 1\.</);
    expect(out).not.toContain("pt-player-wait-profile");
  });

  it("a guest from Rooms waiting for a profile: said next to them, with Guests play as (13.1.10)", () => {
    installWindowStub();
    const waiting = {
      ...engine,
      guests: [{ id: 9, name: "Eve", player: 2, state: "picking_user", connected: true, plays_as: null, seat_note: null, wait_profile: true }],
    };
    const s = readJoinState(waiting);
    expect(s.guests[0].waitProfile).toBe(true);
    expect(readJoinState(engine).guests.every((g) => !g.waitProfile)).toBe(true);
    const out = renderToStaticMarkup(
      <PlayTogetherPanel addr="192.168.1.100" state={s} onState={() => {}} onClose={() => {}} onPhones={() => {}} />,
    );
    expect(out).toContain("Waiting for you to choose who they play as");
    expect(out).toMatch(/data-testid="pt-player-wait-profile-choose">(<span[^>]*>)?Players play as</);
    // Not "Picking a user on the TV": they have no controller to pick with.
    expect(out).toMatch(/data-testid="pt-player-status">Waiting</);
    expect(out).not.toContain("Picking a user on the TV");
  });

  it("the Allow prompt over the picture names the profile, not when the stream's controller is next", () => {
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

describe("Guests play as: Settings", () => {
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
  };

  it("reads the signed-in profiles (never 0 or the PS5's 'nobody') and the choices", () => {
    const p = readProfiles(profiles);
    expect(p.users.map((u) => [u.id, u.foreground])).toEqual([
      [268435458, true],
      [8192, false],
    ]);
    expect(p.seats).toEqual([{ player: 2, user: 8192, name: "Guest 1", owner: false }]);
    expect(p.companion).toBe("running");
    expect(readProfiles(null)).toEqual({ users: [], seats: [], companion: null });
  });

  it("a profile is on one player at most, and Let the TV ask removes the choice", () => {
    const guest = { id: 8192, name: "Guest 1", foreground: false };
    const me = { id: 268435458, name: "Me", foreground: true };
    let seats = withSeat([], 3, guest, false);
    expect(seats).toEqual([{ player: 3, user: 8192, name: "Guest 1", owner: false }]);
    // chosen for Player 2: it moves there
    seats = withSeat(seats, 2, guest, false);
    expect(seats).toEqual([{ player: 2, user: 8192, name: "Guest 1", owner: false }]);
    // the owner's profile carries the host's confirmation
    seats = withSeat(seats, 4, me, true);
    expect(seats.map((s) => [s.player, s.owner])).toEqual([
      [2, false],
      [4, true],
    ]);
    expect(withSeat(seats, 2, null, false).map((s) => s.player)).toEqual([4]);
  });

  it("sends the choices for this console, and says why the engine refused", async () => {
    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push([url, init?.body ? JSON.parse(String(init.body)) : null]);
        if (url.includes("/api/join/profiles")) return new Response(JSON.stringify(profiles), { status: 200 });
        return new Response(JSON.stringify({ error: "owner_confirm" }), { status: 409 });
      }),
    );
    const seats = [{ player: 2, user: 268435458, name: "Me", owner: false }];
    expect(await joinApi.seats("192.168.1.100", seats)).toEqual({ error: "owner_confirm" });
    expect(calls[0][0]).toMatch(/\/api\/join\/settings$/);
    expect(calls[0][1]).toEqual({ addr: "192.168.1.100", guest_profiles: seats });
    const p = await joinApi.profiles("192.168.1.100");
    expect(calls[1][0]).toMatch(/\/api\/join\/profiles\?addr=192\.168\.1\.100$/);
    expect(p?.users).toHaveLength(2);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 502 })));
    expect(await joinApi.profiles("192.168.1.100")).toBeNull();
  });
});

describe("a profile chosen while the PS5 can't say which one is the host's", () => {
  const user = { id: 268435459, name: "Guest 1", foreground: false };
  const answering = (first: string | null) => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        const error = bodies.length === 1 ? first : null;
        return new Response(JSON.stringify(error ? { error } : { settings: {} }), { status: error ? 409 : 200 });
      }),
    );
    return bodies;
  };

  it("asks the same question as for the host's own profile, and saves it confirmed on a yes", async () => {
    const bodies = answering("owner_unknown");
    const ask = vi.fn(async () => true);
    expect(await saveSeat("192.168.1.100", [], 2, user, false, ask)).toEqual({ error: null });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(bodies).toEqual([
      { addr: "192.168.1.100", guest_profiles: [{ player: 2, user: user.id, name: "Guest 1", owner: false }] },
      { addr: "192.168.1.100", guest_profiles: [{ player: 2, user: user.id, name: "Guest 1", owner: true }] },
    ]);
  });

  it("changes nothing on a no, and asks nothing when the PS5 answered", async () => {
    let bodies = answering("owner_unknown");
    expect(await saveSeat("192.168.1.100", [], 2, user, false, async () => false)).toEqual({ error: "cancelled" });
    expect(bodies).toHaveLength(1);
    bodies = answering(null);
    const ask = vi.fn(async () => true);
    expect(await saveSeat("192.168.1.100", [], 2, user, false, ask)).toEqual({ error: null });
    expect(ask).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(1);
  });
});

describe("a guest from Rooms waiting for a profile (13.1.11)", () => {
  const waiting = (why: string | undefined) => ({
    ...engine,
    guests: [{ id: 9, name: "Eve", player: 2, state: "picking_user", connected: true, wait_profile: true, wait_why: why }],
  });

  it("says why they wait and offers Let them pick on the TV next to Guests play as", () => {
    installWindowStub();
    const s = readJoinState(waiting("owner"));
    expect(s.guests[0]).toMatchObject({ waitProfile: true, waitWhy: "owner", tvPick: false });
    const out = renderToStaticMarkup(
      <PlayTogetherPanel addr="192.168.1.100" state={s} onState={() => {}} onClose={() => {}} onPhones={() => {}} />,
    );
    expect(out).toContain('data-why="owner"');
    expect(out).toContain("You chose your own profile. People from Rooms can&#x27;t play as it: choose another one.");
    expect(out).toMatch(/data-testid="pt-player-let-pick"[^>]*>(<span[^>]*>)?Let them pick on the TV</);
    const none = renderToStaticMarkup(
      <PlayTogetherPanel addr="192.168.1.100" state={readJoinState(waiting("none"))} onState={() => {}} onClose={() => {}} onPhones={() => {}} />,
    );
    expect(none).toContain("Sign in another user on your PS5 and choose it in Players play as");
    expect(readJoinState(waiting("not_seated")).guests[0].waitWhy).toBe("not_seated");
    // An odd word reads as nothing said; not waiting: no why.
    expect(readJoinState(waiting("zzz")).guests[0].waitWhy).toBeNull();
    expect(readJoinState(engine).guests[0].waitWhy).toBeNull();
  });

  it("Let them pick on the TV asks the engine for that one guest", async () => {
    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push([url, init?.body ? JSON.parse(String(init.body)) : null]);
        if (url.includes("/api/join/let_pick")) return new Response(JSON.stringify({ error: "not_waiting" }), { status: 409 });
        return new Response("{}", { status: 200 });
      }),
    );
    expect(await joinApi.letPick("192.168.1.100", 9)).toEqual({ error: "not_waiting" });
    expect(calls[0][0]).toMatch(/\/api\/join\/let_pick$/);
    expect(calls[0][1]).toEqual({ addr: "192.168.1.100", id: 9 });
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
