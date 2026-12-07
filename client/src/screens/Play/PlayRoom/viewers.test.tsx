// Viewers in Play Rooms, the host's side: what the engine's state reads as, what each call sends,
// what the host is offered, and the one-time note.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readRoom, readRoomAsk, readSavedRoom, refusalOf, roomApi } from "../../../lib/room/room";
import { markViewersNoteSeen, viewersNeedNote, viewersNoteSeen } from "../../../lib/room/viewersNote";
import { useRoomDraft } from "../../../state/roomDraft";
import { installWindowStub } from "../../../test-utils/storage";
import { askLine, askSeat, JoinAsks, seatAskLine } from "../PlayTogether";
import { freeSeats, readJoinState, seatAsks, viewersIn } from "../playTogetherState";
import { createBody, CreateRoomFields } from "./CreateRoom";
import { playerActions } from "./PlayerMenu";
import { refusalText } from "./useRoomActions";
import { viewerActions, ViewersChoice, ViewersGroup, viewerStatusText, ViewersTrustNote } from "./Viewers";

const html = (el: ReactElement) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);
const tr = ((_k: string, v: Record<string, unknown> | undefined, f: string) => f.replace(/\{(\w+)\}/g, (_m, k: string) => String(v?.[k] ?? ""))) as never;
const actions = {} as never;

/** GET /api/join as the 13.0.8 engine sends it, with two viewers (one asking for a seat) and two
 *  asks. */
const engineState = {
  open: true,
  room: { name: "Couch", visibility: "friends", size: 3, viewers_max: 2, viewers_in: 2, watchers: 2, chat: "on", voice: "open" },
  room_saved: { visibility: "friends", size: 3, viewers_max: 2, watchers: 2 },
  guests: [{ id: 4, name: "Sam", player: 2, state: "playing", role: "player", caps: ["viewers", "ready"], can_watch: true }],
  viewers: [
    { id: 7, name: "Vic", role: "viewer", player: 0, state: "watching", paused: false, pause: null, talk: true, can_play: true, tag: "4F2A", came: "invite", asks_seat: true, asks_seat_s: 12 },
    { id: 9, name: "Val", role: "viewer", player: 0, state: "paused", paused: true, pause: "players", talk: false, can_play: false, came: "rooms", asks_seat: false, asks_seat_s: null },
  ],
  viewers_in: 2,
  viewers_max: 2,
  players_trouble: true,
  pending: [
    { id: 21, name: "Ned", role: "viewer", came: "rooms" },
    { id: 22, name: "Ola", role: "player", can_watch: true, came: "invite" },
  ],
};

beforeEach(() => {
  installWindowStub();
});
afterEach(() => vi.unstubAllGlobals());

describe("viewers: the host's state", () => {
  it("reads players and viewers apart, with why a viewer is paused", () => {
    const s = readJoinState(engineState);
    expect(s.guests.map((g) => [g.name, g.canWatch])).toEqual([["Sam", true]]);
    expect(s.viewers.map((v) => [v.id, v.status, v.pause, v.talk, v.canPlay])).toEqual([
      [7, "watching", null, true, true],
      [9, "paused", "players", false, false],
    ]);
    expect(s.viewers[0].room.tag).toBe("4F2A");
    expect(s.viewers[1].room.fromRooms).toBe(true);
    expect(s.playersTrouble).toBe(true);
    expect(s.room.viewersMax).toBe(2);
    expect(s.roomSaved?.viewersMax).toBe(2);
    // A viewer never shows as a player, even from an engine that listed one among the guests.
    const mixed = readJoinState({ guests: [{ id: 1, name: "X", player: 0, role: "viewer" }, ...engineState.guests] });
    expect(mixed.guests.map((g) => g.name)).toEqual(["Sam"]);
    // Someone who left still shows, but is not counted in.
    const left = readJoinState({ viewers: [{ id: 1, name: "L", state: "left" }, { id: 2, name: "M", state: "reconnecting", reconnect_left_s: 40 }] });
    expect(viewersIn(left).map((v) => v.id)).toEqual([2]);
    expect(viewerStatusText(tr, left.viewers[1])).toBe("Reconnecting 0:40");
  });

  it("an engine from before viewers has none, and nothing to set", () => {
    const s = readJoinState({ open: true, room: { name: "Couch", watchers: 2 }, room_saved: { watchers: 2 }, guests: [{ id: 4, name: "Sam", player: 2 }] });
    expect(s.viewers).toEqual([]);
    expect(s.room.viewersMax).toBeNull();
    expect(s.roomSaved?.viewersMax).toBeNull();
    expect(s.guests[0].canWatch).toBe(false);
    expect(html(<ViewersGroup state={s} actions={actions} />)).toBe("");
    expect(readRoom({ viewers_max: 9 }).viewersMax).toBe(9);
    expect(readRoom({ viewers_max: 40 }).viewersMax).toBe(16);
    expect(readSavedRoom({ viewers_max: 0 })?.viewersMax).toBe(0);
  });

  it("an ask says what it is for: to play, to watch, or of a kind the engine names", () => {
    const s = readJoinState(engineState);
    expect(s.asks.map((a) => [a.room?.role, a.room?.kind, a.room?.canWatch])).toEqual([
      ["viewer", null, false],
      ["player", null, true],
    ]);
    expect(askLine(tr, s.asks[0])).toBe("Ned wants to watch");
    expect(askLine(tr, s.asks[1])).toBe("Ola wants to play with you");
    expect(s.asks.map(askSeat)).toEqual([false, true]);
    // An older engine's ask (no role) is an ask to play.
    expect(readRoomAsk({ id: 1, name: "Jo" }).role).toBe("player");
    // Over the picture: someone who wants to watch is never offered Player 1 or "all from that PS5".
    const over = html(<JoinAsks addr="c" asks={[{ id: 21, name: "Ned", room: { ...readRoomAsk({ role: "viewer", own: true, players: [1, 2] }) } }]} seatNext />);
    expect(over).toContain("Ned wants to watch");
    expect(over).toContain('data-testid="pt-allow"');
    expect(over).not.toContain("pt-allow-its-me");
    expect(over).not.toContain("pt-allow-group");
    expect(over).not.toContain("pt-ask-seat");
    // …and an ask of a kind this app has never heard of still shows, with yes and no.
    const odd = html(<JoinAsks addr="c" asks={[{ id: 30, name: "Zed", room: readRoomAsk({ role: "viewer", kind: "later_word" }) }]} />);
    expect(odd).toContain('data-testid="pt-allow"');
    expect(odd).toContain('data-testid="pt-deny"');
  });

  it("a viewer's ask for a seat is on their row, never among the asks to come in", () => {
    const s = readJoinState(engineState);
    expect(s.viewers.map((v) => [v.id, v.asksSeat, v.asksSeatS])).toEqual([
      [7, true, 12],
      [9, false, null],
    ]);
    expect(seatAsks(s).map((v) => v.id)).toEqual([7]);
    expect(seatAskLine(tr, s.viewers[0])).toBe("Vic is watching and asks for a seat");
    // Only one the host can seat (their app takes a seat), still in; oldest ask first.
    const more = readJoinState({
      viewers: [
        { id: 1, name: "A", can_play: true, asks_seat: true, asks_seat_s: 3 },
        { id: 2, name: "B", can_play: true, asks_seat: true, asks_seat_s: 40 },
        { id: 3, name: "C", can_play: false, asks_seat: true, asks_seat_s: 50 },
        { id: 4, name: "D", can_play: true, asks_seat: true, asks_seat_s: 60, state: "left" },
      ],
    });
    expect(seatAsks(more).map((v) => v.id)).toEqual([2, 1]);
    // An engine from before the ask says nothing: no ask.
    expect(seatAsks(readJoinState({ viewers: [{ id: 1, name: "A", can_play: true }] }))).toEqual([]);
    // Over the picture: shown when no ask to come in waits, with Give a seat and Not now.
    const over = html(<JoinAsks addr="c" asks={[]} seatAsks={seatAsks(s)} />);
    expect(over).toContain("Vic is watching and asks for a seat");
    expect(over).toContain('data-testid="pt-seat-ask-give"');
    expect(over).toContain('data-testid="pt-seat-ask-no"');
    expect(over).toContain('data-viewer="7"');
    // An ask to come in goes first (it is refused after 90 s; a seat ask waits 120 s).
    const both = html(<JoinAsks addr="c" asks={s.asks} seatAsks={seatAsks(s)} />);
    expect(both).toContain("Ned wants to watch");
    expect(both).not.toContain("pt-seat-ask");
    expect(html(<JoinAsks addr="c" asks={[]} />)).toBe("");
  });
});

describe("viewers: the calls", () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        calls.push({ url: String(url).replace(/^https?:\/\/[^/]+/, ""), body: init?.body ? JSON.parse(init.body) : null });
        return { status: 200, text: async () => "{\"ok\":true}" };
      }),
    );
  });

  it("each action sends what the engine takes, a viewer always by id", async () => {
    await roomApi.update("c", { viewers: 3 });
    await roomApi.viewer("c", { id: 7, pause: true });
    await roomApi.viewer("c", { all: true, pause: false });
    await roomApi.viewer("c", { id: 7, talk: true });
    await roomApi.toViewer("c", 4);
    await roomApi.toSeat("c", 7, 3);
    await roomApi.toSeat("c", 7, "seat");
    await roomApi.kickViewer("c", 7, null);
    await roomApi.kickViewer("c", 7, "always");
    await roomApi.muteViewer("c", 7, { chat: true });
    await roomApi.letWatch("c", 22);
    await roomApi.declineSeat("c", 7);
    expect(calls).toEqual([
      { url: "/api/join/room", body: { addr: "c", viewers: 3 } },
      { url: "/api/join/viewer", body: { addr: "c", id: 7, pause: true } },
      { url: "/api/join/viewer", body: { addr: "c", all: true, pause: false } },
      { url: "/api/join/viewer", body: { addr: "c", id: 7, talk: true } },
      { url: "/api/join/seat", body: { addr: "c", id: 4, to: "watch" } },
      { url: "/api/join/seat", body: { addr: "c", id: 7, to: 3 } },
      { url: "/api/join/seat", body: { addr: "c", id: 7, to: "seat" } },
      { url: "/api/join/kick", body: { addr: "c", id: 7 } },
      { url: "/api/join/kick", body: { addr: "c", id: 7, block: "always" } },
      { url: "/api/join/mute", body: { addr: "c", id: 7, chat: true } },
      { url: "/api/join/decide", body: { addr: "c", id: 22, allow: "watch" } },
      { url: "/api/join/viewer", body: { addr: "c", id: 7, seat_ask: false } },
    ]);
  });

  it("a refusal is told in words", () => {
    for (const [word, text] of [
      ["no_viewers", "This room takes no viewers."],
      ["viewers_full", "All the viewers' places are taken."],
      ["old_client", "too old for that"],
      ["group", "they stay a player"],
      ["full", "No seat is free."],
      ["not_free", "No seat is free."],
      ["no_viewer", "isn't in the room any more"],
    ] as const) {
      expect(refusalOf(409, { error: word })).toBe(word);
      expect(refusalText(tr, word)).toContain(text);
    }
  });

  it("the create form sends how many may watch only when the host changed it", () => {
    expect(createBody({})).toEqual({});
    expect(createBody({ viewers: 0 })).toEqual({ viewers: 0 });
    expect(createBody({ viewers: 4, visibility: "friends" }).viewers).toBe(4);
  });
});

describe("viewers: what the host is offered", () => {
  const s = readJoinState(engineState);

  it("a viewer: pause or resume, talk, mute, a free seat (only when their app can), remove", () => {
    const kinds = (v: (typeof s.viewers)[number], o: Parameters<typeof viewerActions>[1]) =>
      viewerActions(v, o).map((a) => (a.kind === "seat" ? `seat${a.to}` : "on" in a ? `${a.kind}:${a.on}` : a.kind));
    const on = { seats: [3], voice: true, chat: true };
    expect(kinds(s.viewers[0], on)).toEqual(["pause:true", "talk:false", "mute_voice:true", "mute_chat:true", "seat3", "remove"]);
    // Paused, cannot take a seat from their app, never asked to talk: resume, let talk, mute chat.
    expect(kinds(s.viewers[1], on)).toEqual(["pause:false", "talk:true", "mute_chat:true", "remove"]);
    // Voice and chat off in the room, no seat free.
    expect(kinds(s.viewers[0], { seats: [], voice: false, chat: false })).toEqual(["pause:true", "remove"]);
    expect(viewerActions({ ...s.viewers[0], status: "left" }, on)).toEqual([]);
    // Seats: Player 2 up to the room's size, never Player 1.
    expect(freeSeats(4, [2])).toEqual([3, 4]);
    expect(freeSeats(2, [2])).toEqual([]);
    expect(freeSeats(3, [1])).toEqual([2, 3]);
  });

  it("pass your controller (#1076): to a viewer or a player while you watch, and take it back", () => {
    const kinds = (v: (typeof s.viewers)[number], o: Parameters<typeof viewerActions>[1]) => viewerActions(v, o).map((a) => a.kind);
    const v = s.viewers[0];
    expect(v.canPlay).toBe(true);
    const on = { seats: [], voice: false, chat: false };
    expect(kinds(v, { ...on, pass: true })).toEqual(["pause", "pass", "remove"]);
    expect(kinds(v, { ...on, pass: false })).toEqual(["pause", "remove"]);
    // Never someone from the public Rooms list, nor one whose app can't take a seat.
    expect(kinds({ ...v, room: { ...v.room, fromRooms: true } }, { ...on, pass: true })).not.toContain("pass");
    expect(kinds({ ...v, canPlay: false }, { ...on, pass: true })).not.toContain("pass");

    const o = { size: 3, taken: [2], streamSeatAllowed: false, pictureHere: true, voice: false, chat: false };
    const g = { ...s.guests[0], room: { ...s.guests[0].room, fromRooms: false } };
    const acts = (guest: typeof g, opts = o) => playerActions(guest, opts).map((a) => a.kind);
    expect(acts(g)).toContain("pass");
    expect(acts(g, { ...o, pictureHere: false })).not.toContain("pass");
    expect(acts(g, { ...o, taken: [1, 2] })).not.toContain("pass");
    expect(acts({ ...g, room: { ...g.room, fromRooms: true } })).not.toContain("pass");
    // Passed: "Take your controller back".
    const read = (row: Record<string, unknown>) => readJoinState({ guests: [{ id: 4, name: "Sam", player: 1, stream_seat: true, ...row }] }).guests[0];
    expect(read({ passed: true }).passed).toBe(true);
    expect(read({}).passed).toBe(false);
    expect(playerActions(read({ passed: true }), o)).toContainEqual({ kind: "take1", passed: true });
    expect(playerActions(read({}), o)).toContainEqual({ kind: "take1", passed: false });
  });

  it("a player: Make a viewer only with an app that knows viewers and a place free", () => {
    const o = { size: 3, taken: [2], streamSeatAllowed: false, pictureHere: true, voice: false, chat: false };
    const g = s.guests[0];
    const has = (guest: typeof g, viewerPlace: boolean) => playerActions(guest, { ...o, viewerPlace }).some((a) => a.kind === "watch");
    expect(has(g, true)).toBe(true);
    expect(has(g, false)).toBe(false);
    expect(has({ ...g, canWatch: false }, true)).toBe(false);
    expect(has({ ...g, status: "left" }, true)).toBe(false);
    // The engine's `can_watch` decides (an old app, or one of a PS5's controllers: false), even
    // where `caps` would say yes; an engine without it is read from `caps`.
    const read = (row: Record<string, unknown>) => readJoinState({ guests: [{ id: 4, name: "Sam", player: 2, ...row }] }).guests[0];
    expect(has(read({ caps: ["viewers"], can_watch: false }), true)).toBe(false);
    expect(has(read({ caps: [], can_watch: true }), true)).toBe(true);
    expect(has(read({ caps: ["viewers"] }), true)).toBe(true);
    expect(has(read({}), true)).toBe(false);
  });

  it("the people list has the viewers as their own group, with counts and one calm note", () => {
    const out = html(<ViewersGroup state={s} actions={actions} />);
    expect(out).toContain("Viewers (2 of 2)");
    expect(out).toContain("Watching");
    expect(out).toContain("Paused to keep the game smooth");
    expect(out).toContain("May talk");
    expect(out).toContain('data-testid="pt-viewers-trouble"');
    expect(out).toContain('data-testid="pt-viewers-pause-all"');
    expect(out).toContain('data-testid="pt-viewers-resume-all"');
    expect(out).toContain('data-testid="pt-viewer-pause"');
    expect(out).toContain('data-testid="pt-viewer-resume"');
    expect(viewerStatusText(tr, { status: "paused", pause: "host", reconnectingLeftS: null })).toBe("Paused by you");
    // Vic asked for a seat: said on their row, with Give a seat and Not now; Val did not.
    expect(out.match(/data-testid="pt-viewer-asks-seat"/g)?.length).toBe(1);
    expect(out).toContain("Asks for a seat");
    expect(out).toContain('data-testid="pt-viewer-seat-ask-give"');
    expect(out).toContain('data-testid="pt-viewer-seat-ask-no"');
    // Nobody watching, the room takes viewers: said so, with nothing to pause.
    const none = html(<ViewersGroup state={{ ...s, viewers: [] }} actions={actions} />);
    expect(none).toContain("Viewers (0 of 2)");
    expect(none).toContain("Nobody is watching.");
    expect(none).not.toContain("pt-viewers-pause-all");
    expect(none).not.toContain("pt-viewers-trouble");
    // Viewers off: gone, unless someone is still watching (lowering it removes nobody).
    const off = { ...s, room: { ...s.room, viewersMax: 0 } };
    expect(html(<ViewersGroup state={{ ...off, viewers: [] }} actions={actions} />)).toBe("");
    expect(html(<ViewersGroup state={off} actions={actions} />)).toContain("Viewers (2 of 0)");
  });

  it("the setting: Off and 1 to 16, with what a viewer costs", () => {
    const out = html(<ViewersChoice value={2} onPick={() => {}} testId="room-viewers" streamKbps={10000} />);
    for (const n of [0, 1, 2, 3, 4, 8, 16]) expect(out).toContain(`data-testid="room-viewers-${n}"`);
    expect(out).not.toContain('data-testid="room-viewers-17"');
    expect(out).toContain("Each viewer uses about 10 Mbps of your upload (20 Mbps for 2).");
    expect(out).not.toContain("room-viewers-golive");
    // Above a few: Go live for a bigger audience. Auto counts its top rate (15 Mbps).
    const many = html(<ViewersChoice value={6} onPick={() => {}} testId="room-viewers" />);
    expect(many).toContain("Each viewer uses about 15 Mbps of your upload (90 Mbps for 6).");
    expect(many).toContain("For a bigger audience, use Go live.");
    expect(html(<ViewersChoice value={0} onPick={() => {}} testId="room-viewers" />)).not.toContain("room-viewers-upload");
    expect(out).toMatch(/aria-checked="true"[^>]*data-testid="room-viewers-2"/);
    expect(out).toContain("another copy of the picture");
    // Create a Play Room: there with an engine that knows viewers, not with one before.
    useRoomDraft.getState().clear();
    const fields = (saved: unknown) =>
      html(<CreateRoomFields invites="anywhere" defaultName="Sam's room" savedSize={4} saved={readSavedRoom(saved)} />);
    expect(fields({ viewers_max: 2 })).not.toContain("room-viewers-trust");
    expect(fields({ watchers: 2 })).not.toContain("room-viewers");
  });
});

describe("viewers: the one-time note", () => {
  it("is for viewers in a room others can find", () => {
    expect(viewersNeedNote(2, "private")).toBe(false);
    expect(viewersNeedNote(0, "public")).toBe(false);
    expect(viewersNeedNote(null, "public")).toBe(false);
    expect(viewersNeedNote(1, "friends")).toBe(true);
    expect(viewersNeedNote(4, "public")).toBe(true);
  });

  it("shows once on this device and is remembered", () => {
    expect(viewersNoteSeen()).toBe(false);
    expect(html(<ViewersTrustNote when={false} />)).toBe("");
    expect(html(<ViewersTrustNote when />)).toContain("sees everything on your PS5&#x27;s screen");
    markViewersNoteSeen();
    expect(viewersNoteSeen()).toBe(true);
    expect(html(<ViewersTrustNote when />)).toBe("");
  });
});
