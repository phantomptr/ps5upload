import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../../test-utils/storage";
import { RoomCardView } from "../../../components/RoomCardView";
import { RoomChatBox } from "../../../components/RoomChatBox";
import { PingBars } from "../../../components/PingBars";
import { KnockForm } from "../../../components/RoomsBrowserCore";
import { readJoinState } from "../playTogetherState";
import { playerActions, stillThatPlayer } from "./PlayerMenu";
import { closeQuestion, listedText, RoomHeader } from "./RoomHeader";
import { ApprovalFields, createBody, CreateRoomFields, draftProblem } from "./CreateRoom";
import { JoinAsks } from "../PlayTogether";
import { VisibilityPicker } from "./roomControls";
import { readRoomAsk, readSavedRoom } from "../../../lib/room/room";
import { useRoomDraft } from "../../../state/roomDraft";
import { refusalText } from "./useRoomActions";
import type { RoomCard } from "../../../lib/room/rooms";
import { artImage } from "../../../lib/room/roomArt";

const html = (el: ReactElement) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);
const tr = ((_k: string, _v: Record<string, unknown> | undefined, f: string) => f) as never;
afterEach(() => vi.unstubAllGlobals());

const card: RoomCard = {
  room: "A".repeat(22),
  name: "Couch chaos",
  host: "Sam",
  tag: "4f2a",
  game: { title: "It Takes Two", id: "PPSA01234" },
  proto: 2,
  ver: "13.0.0",
  caps: [],
  inRoom: 1,
  size: 2,
  pw: true,
  lang: "en",
  region: "eu-west",
  estMs: 70,
  ageS: 0,
  pk: null,
  art: null,
  viewersIn: 0,
  viewersMax: 0,
  net: "unknown",
};

describe("Play Room screens", () => {
  it("a room card: three lines of facts, lock, about-ping, and its button", () => {
    installWindowStub();
    const out = html(<RoomCardView card={card} expected={{ ms: 70, kind: "about", tier: "playable" }} action="ask" onAction={() => {}} onDetails={() => {}} />);
    expect(out).toContain("Couch chaos");
    expect(out).toContain("Sam 4F2A");
    expect(out).toContain("It Takes Two · 1/2 · English · Europe West");
    expect(out).toContain('data-testid="room-card-lock"');
    expect(out).toContain("about 70 ms");
    expect(out).toContain("Ask to join");
    const full = html(<RoomCardView card={{ ...card, inRoom: 2 }} expected={null} action="full" onAction={() => {}} />);
    expect(full).toMatch(/disabled=""[^>]*data-testid="room-card-action"/);
    const old = html(<RoomCardView card={{ ...card, proto: 5 }} expected={null} action="update" onAction={() => {}} />);
    expect(old).toContain("Update to join (needs PS5Upload 16.0.0 or newer)");
  });

  it("a room card's cover: this device's own, else the host's blur, else a letter", () => {
    const props = { card, expected: null, action: "ask" as const, onAction: () => {} };
    const letter = html(<RoomCardView {...props} />);
    expect(letter).toContain(">I</span>");
    expect(letter).not.toContain("room-card-art");
    // The blur: a picture made on this device from the host's code, and no letter over it.
    const blur = artImage("AUmQpiLXZ4yXd2abdpmZKHKIiH6J6IiJ")!;
    const withArt = html(<RoomCardView {...props} art={blur} />);
    expect(withArt).toContain('data-testid="room-card-art"');
    expect(withArt).toContain(`src="${blur}"`);
    expect(withArt).not.toContain(">I</span>");
    // The viewer's own sharp cover wins.
    const own = html(<RoomCardView {...props} art={blur} cover={<b data-testid="own-cover" />} />);
    expect(own).toContain("own-cover");
    expect(own).not.toContain("room-card-art");
    // A code that is no code gives no picture: the letter.
    expect(html(<RoomCardView {...props} art={artImage("<img src=x>")} />)).toContain(">I</span>");
  });

  it("ping bars: bars, word and ms; hollow for an estimate", () => {
    installWindowStub();
    const live = html(<PingBars tier="good" ms={34} />);
    expect(live).toContain('data-bars="3"');
    expect(live).toContain("34 ms");
    expect(html(<PingBars tier="playable" ms={70} estimate />)).toContain('data-kind="estimate"');
    expect(html(<PingBars tier={null} ms={null} />)).toContain("—");
  });

  it("chat box: quick messages always, typed text only when on, muted and off say so", () => {
    installWindowStub();
    const props = { lines: [{ n: 1, from: "Mia", mine: false, quick: 2, text: null, times: 3 }], onSend: () => {}, ensureNotice: async () => true };
    const on = html(<RoomChatBox {...props} mode="on" />);
    expect(on).toContain("Ready!");
    expect(on).toContain("×3");
    expect(on).toContain('data-testid="room-chat-input"');
    expect(html(<RoomChatBox {...props} mode="quick" />)).not.toContain("room-chat-input");
    expect(html(<RoomChatBox {...props} mode="off" />)).toContain("Chat is off");
    expect(html(<RoomChatBox {...props} mode="on" mutedByHost />)).toContain("The host muted chat for you");
  });

  it("the knock form asks the password only for a locked room", () => {
    installWindowStub();
    expect(html(<KnockForm card={{ name: "Couch", pw: true }} dark={false} defaultName="Jo" onGo={() => {}} />)).toContain("room-knock-password");
    expect(html(<KnockForm card={{ name: "Couch", pw: false }} dark={false} defaultName="Jo" onGo={() => {}} />)).not.toContain("room-knock-password");
  });

  it("the header: chips, players, listed state; close names who leaves", () => {
    installWindowStub();
    const state = readJoinState({
      open: true,
      guests: [{ id: 1, name: "Mia", player: 2, state: "playing" }],
      room: { name: "Couch chaos", visibility: "public", size: 2, password: true, lock: true, listed: { state: "listed" }, open_for_s: 600 },
    });
    const actions = {} as never;
    const out = html(<RoomHeader state={state} actions={actions} onClose={() => {}} onRules={() => {}} lang="en" now={Date.now()} />);
    expect(out).toContain("Your room · Couch chaos");
    expect(out).toContain('data-testid="room-chip-password"');
    expect(out).toContain('data-testid="room-chip-locked"');
    expect(out).toContain("Full (2 of 2)");
    expect(out).toContain("No one new can ask");
    expect(listedText(tr, { ...state.room, locked: false })).toBe("Listed in Rooms");
    expect(closeQuestion(tr, ["Sam", "Mia"], "en")).toBe("Close your room? Sam and Mia leave the game.");
    expect(closeQuestion(tr, ["Mia"], "en")).toBe("Close your room? Mia leaves the game.");
    expect(closeQuestion(tr, [], "en")).toBe("Close your room?");
  });

  it("player menu: free seats, Player 1 never for strangers, mutes, remove", () => {
    const g = { player: 2, status: "playing" as const, streamSeat: false, room: { source: "rooms" as const, tag: null, muted: { voice: false, chat: true }, fromRooms: true, friend: null, speaking: false, ready: false, joinedAt: null, client: null } };
    const o = { size: 4, taken: [2, 3], streamSeatAllowed: true, pictureHere: false, voice: true, chat: true };
    expect(playerActions(g, o)).toEqual([{ kind: "move", to: 4 }, { kind: "mute_voice", on: true }, { kind: "mute_chat", on: false }, { kind: "remove" }]);
    const friend = { ...g, room: { ...g.room, fromRooms: false, source: "invite" as const } };
    expect(playerActions(friend, o).some((a) => a.kind === "give1")).toBe(true);
    expect(playerActions(friend, { ...o, pictureHere: true }).some((a) => a.kind === "give1")).toBe(false);
    expect(playerActions({ ...friend, player: 1, streamSeat: true }, o).some((a) => a.kind === "take1")).toBe(true);
    expect(playerActions({ ...g, status: "left" as const }, o)).toEqual([]);
  });

  it("Remove acts only on the person it asked about, not whoever has the seat by then", () => {
    const asked = { id: 7, player: 2 };
    expect(stillThatPlayer(asked, { id: 7, player: 2, status: "playing" })).toBe(true);
    // They left and someone else took Player 2 while the question was up.
    expect(stillThatPlayer(asked, { id: 9, player: 2, status: "playing" })).toBe(false);
    expect(stillThatPlayer(asked, { id: 7, player: 3, status: "playing" })).toBe(false);
    expect(stillThatPlayer(asked, { id: 7, player: 2, status: "left" })).toBe(false);
    expect(stillThatPlayer(asked, null)).toBe(false);
  });

  it("create sends only what was set, the password only when long enough", () => {
    expect(createBody({ name: "  ", password: "abc", visibility: "private" })).toEqual({ visibility: "private" });
    expect(createBody({ name: " Couch ", password: "abcd", visibility: "public", approval: { friends: true, password: true } })).toEqual({
      name: "Couch",
      password: "abcd",
      visibility: "public",
      public_ok: true,
      approval: { friends: true, password: true },
    });
    expect(createBody({ approval: { friends: false, password: true } }).approval).toEqual({ friends: false, password: false });
    expect(createBody({ approval: { friends: true, password: false, household: true } }).approval).toEqual({
      friends: true,
      password: false,
      household: true,
    });
    expect(refusalText(tr, "size_below_players", 3)).toBe("3 people are in; remove someone first.");
  });

  it("create starts from the last room's settings and sends only what changed", () => {
    installWindowStub();
    const saved = readSavedRoom({
      name: "Couch chaos",
      name_default: "Alex's room",
      player: "Alex",
      player_default: "Alex",
      visibility: "friends",
      size: 3,
      password: true,
      approval: { friends: false, password: true },
      chat: "quick",
      watchers: 0,
      nearby: false,
    })!;
    useRoomDraft.getState().clear();
    const out = html(<CreateRoomFields invites="anywhere" savedSize={4} defaultName="PS5's room" saved={saved} />);
    expect(out).toContain('data-testid="room-saved-note"');
    expect(out).toMatch(/value="Alex"[^>]*data-testid="room-player-name"|data-testid="room-player-name"[^>]*value="Alex"/);
    expect(out).toMatch(/value="Couch chaos"/);
    expect(out).toContain("Your room still has the password from last time.");
    expect(out).toContain('data-testid="room-password-remove"');
    // A saved Friends room reads as Private (Friends is merged into it): two choices, Private picked.
    expect(out).not.toContain('data-testid="room-vis-friends"');
    expect(out).toMatch(/data-testid="room-vis-private"><input[^>]*checked=""/);
    expect(out).toContain('data-testid="room-locked-how"');
    // Visible without opening Advanced: size and the played-with switch (off as saved); chat,
    // voice and the rest are folded. (Viewers too, with an engine that has them: viewers.test.)
    expect(out).toContain('data-testid="room-size"');
    expect(out).toMatch(/data-testid="room-approval-friends"><div[^>]*><button[^>]*aria-checked="false"/);
    expect(out).toContain('data-testid="room-advanced-toggle"');
    expect(out).not.toContain('data-testid="room-chat-mode"');
    // Nothing changed: nothing sent, the engine opens the same room.
    expect(createBody({}, saved)).toEqual({});
    expect(createBody({ name: "Couch chaos", player: " Alex " }, saved)).toEqual({});
    // A name emptied goes back to its default; a new one is sent; so is "Your name".
    expect(createBody({ name: "  " }, saved)).toEqual({ name: "" });
    expect(createBody({ name: "Movie night", player: "Sam" }, saved)).toEqual({ name: "Movie night", player: "Sam" });
    // The kept password: left alone, removed, or replaced; "the password lets people in" needs one.
    expect(createBody({ approval: { friends: true, password: true } }, saved).approval).toEqual({ friends: true, password: true });
    expect(createBody({ password_remove: true, approval: { friends: true, password: true } }, saved)).toEqual({
      password: "",
      approval: { friends: true, password: false },
    });
    expect(createBody({ password_remove: true, password: "newpass" }, saved)).toEqual({ password: "newpass" });
    expect(createBody({ password_remove: true })).toEqual({});
    // A first room: no note, an empty name with the default as its placeholder.
    const fresh = readSavedRoom({ name_default: "Sunny Otter's room", player_default: "Sunny Otter" });
    const first = html(<CreateRoomFields invites="anywhere" savedSize={4} defaultName="PS5's room" saved={fresh} />);
    expect(first).not.toContain('data-testid="room-saved-note"');
    expect(first).toContain('placeholder="Sunny Otter"');
    expect(first).toContain("Sunny Otter&#x27;s room");
    expect(first).not.toContain('data-testid="room-friends-how"');
    // A name or password that can't be used holds the start.
    expect(draftProblem({ password: "abc" })).toBe(true);
    expect(draftProblem({ player: "www.example.com" })).toBe(true);
    expect(draftProblem({ name: "Couch chaos", player: "Alex", password: "abcd" })).toBe(false);
    expect(draftProblem({})).toBe(false);
  });

  it("Public and Private only; how friends work is said where Public is picked", () => {
    const pub = html(<VisibilityPicker value="public" onPick={() => {}} publicWhy={null} />);
    expect(pub).toContain("How friends work:");
    expect(pub).not.toContain('data-testid="room-vis-friends"');
    for (const v of ["private", "friends"] as const) {
      const out = html(<VisibilityPicker value={v} onPick={() => {}} publicWhy={null} />);
      expect(out).not.toContain("How friends work:");
      expect(out).toMatch(/data-testid="room-vis-private"><input[^>]*checked=""/);
    }
  });

  it("an ask says who it is only as far as it was checked", () => {
    const ask = (o: Record<string, unknown>) => [{ id: 1, name: "Sam", room: readRoomAsk(o) }];
    // Proven by the friend pass: the mark, when they last played and what.
    const friend = html(<JoinAsks addr="c" asks={ask({ came: "again", friend: { since_unix: 1_700_000_000, last_unix: 1_700_000_000, game: "ASTRO BOT" } })} />);
    expect(friend).toContain('data-testid="pt-ask-friend"');
    expect(friend).toContain("Played with you before");
    expect(friend).toContain("ASTRO BOT");
    expect(friend).not.toContain('data-testid="pt-ask-new"');
    // Says "friends", shows nothing: new here.
    const says = html(<JoinAsks addr="c" asks={ask({ came: "friends" })} />);
    expect(says).toContain('data-testid="pt-ask-new"');
    expect(says).not.toContain("Played with you before");
    // A friend's name without the pass.
    const fake = html(<JoinAsks addr="c" asks={ask({ came: "rooms", like_friend: "Sam" })} />);
    expect(fake).toContain("Not the Sam you played with");
    expect(fake).not.toContain("Played with you before");
    // An invite the host handed out: no note.
    expect(html(<JoinAsks addr="c" asks={ask({ came: "invite" })} />)).not.toContain("pt-ask-overlay-trust");
  });

  it("approvals offer the household switch (engine approval.household)", () => {
    const out = html(<ApprovalFields approval={{ friends: true, password: false, household: true }} hasPassword={false} onChange={() => {}} />);
    expect(out).toContain("Your own PS5s (the ones PS5Upload knows) get in without asking");
  });
});
