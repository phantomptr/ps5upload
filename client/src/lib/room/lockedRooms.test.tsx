import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LockedRoomView, runningText } from "../../components/RoomCardView";
import { friendLids, readStatus } from "./hubRooms";
import { DEFAULT_QUERY, filtered, queryString, readCard, readLocked, readRoomList, visibleLocked, type LockedRoom } from "./rooms";

// Locked cards (Private rooms, and Friends rooms for anyone who is not a friend): the list shows
// the game, the players and how long the room has been open, and nothing that lets anyone in.

const LID = "Lk3d_9-aZ0bcDEfg";
const ROOM = "R".repeat(21) + "h";
const tr = ((_k: string, _v: Record<string, unknown> | undefined, f: string) => f) as never;

describe("locked rows of the list", () => {
  it("are read apart from the rooms one can join", () => {
    const l = readRoomList({
      rooms: [
        { room: ROOM, name: "Couch chaos", host: "Sam", tag: "4F2A", proto: 2, slots: [1, 4] },
        { lid: LID, locked: true, game: { title: "It Takes Two", id: "PPSA01234" }, slots: [2, 2], age_s: 3720 },
        { lid: "T".repeat(16), locked: true, slots: [1, 4], age_s: 60 },
      ],
    });
    expect(l.rooms.map((c) => c.room)).toEqual([ROOM]);
    expect(l.locked).toEqual([
      { lid: LID, game: { title: "It Takes Two", id: "PPSA01234" }, inRoom: 2, size: 2, ageS: 3720 },
      { lid: "T".repeat(16), game: null, inRoom: 1, size: 4, ageS: 60 },
    ]);
  });

  it("never make a joinable card, whatever else they carry", () => {
    const row = { lid: LID, locked: true, room: ROOM, name: "Couch chaos", host: "Sam", tag: "4F2A", pk: "k".repeat(60), proto: 2, slots: [1, 4] };
    expect(readCard(row)).toBeNull();
    // A row that says it is locked is never a room to join, even without a lid.
    expect(readCard({ ...row, lid: undefined })).toBeNull();
    const l = readRoomList({ rooms: [row] });
    expect(l.rooms).toEqual([]);
    // Only the four fields are kept: a host, a room id or a key on the row goes nowhere.
    expect(Object.keys(l.locked[0]).sort()).toEqual(["ageS", "game", "inRoom", "lid", "size"]);
    expect(JSON.stringify(l.locked)).not.toMatch(/Sam|4F2A|Couch|RRRR|kkkk/);
  });

  it("take only a well-formed listing id", () => {
    expect(readLocked({ lid: "short", locked: true, slots: [1, 4] })).toBeNull();
    expect(readLocked({ lid: `${LID}x`, locked: true, slots: [1, 4] })).toBeNull();
    expect(readLocked({ lid: LID, slots: [1, 4] })).toBeNull();
    expect(readLocked({ lid: LID, locked: true, slots: [9, 99], age_s: -5 })).toMatchObject({ inRoom: 8, size: 8, ageS: 0 });
  });
});

describe("the Show private rooms filter", () => {
  const rows: LockedRoom[] = [
    { lid: LID, game: null, inRoom: 1, size: 4, ageS: 60 },
    { lid: "F".repeat(16), game: null, inRoom: 4, size: 4, ageS: 60 },
  ];

  it("asks the hub for locked rows by default, and not once switched off", () => {
    expect(new URLSearchParams(queryString(DEFAULT_QUERY)).get("locked")).toBe("1");
    expect(new URLSearchParams(queryString({ ...DEFAULT_QUERY, showPrivate: false })).get("locked")).toBeNull();
    // A filter no locked card can match: not asked for at all.
    expect(new URLSearchParams(queryString({ ...DEFAULT_QUERY, lang: "de" })).get("locked")).toBeNull();
    expect(filtered(DEFAULT_QUERY)).toBe(false);
    expect(filtered({ ...DEFAULT_QUERY, showPrivate: false })).toBe(true);
  });

  it("keeps the locked cards a query can show", () => {
    expect(visibleLocked(rows, DEFAULT_QUERY).map((l) => l.lid)).toEqual([LID]);
    expect(visibleLocked(rows, { ...DEFAULT_QUERY, free: false })).toHaveLength(2);
    expect(visibleLocked(rows, { ...DEFAULT_QUERY, showPrivate: false })).toEqual([]);
    // A locked card says nothing of watching, language, region or the host's connection.
    for (const q of [{ watch: true }, { lang: "en" }, { near: true }, { open: true }]) expect(visibleLocked(rows, { ...DEFAULT_QUERY, ...q })).toEqual([]);
  });

  it("leaves out a friend's room, which shows in full in the friends group", () => {
    const st = readStatus({ rooms: { [ROOM]: { listed: false, slots: [1, 4], proto: 2, lid: LID }, ["S".repeat(22)]: { slots: [1, 4], lid: "bad" } } });
    expect(st.rooms[ROOM].lid).toBe(LID);
    expect(st.rooms["S".repeat(22)].lid).toBeNull();
    const lids = friendLids(st);
    expect([...lids]).toEqual([LID]);
    expect(visibleLocked(rows, { ...DEFAULT_QUERY, free: false }, lids).map((l) => l.lid)).toEqual(["F".repeat(16)]);
  });
});

describe("a locked card", () => {
  it("shows the game, the players and the time, and has nothing to press", () => {
    const out = renderToStaticMarkup(<LockedRoomView room={{ lid: LID, game: { title: "It Takes Two", id: "PPSA01234" }, inRoom: 2, size: 4, ageS: 3720 }} />);
    expect(out).toContain("It Takes Two");
    expect(out).toContain("2/4 players");
    expect(out).toContain("Open for 1 h 2 min");
    expect(out).toContain('data-testid="room-locked"');
    expect(out).not.toContain("<button");
    expect(out).not.toContain("<a ");
    expect(out).not.toContain(LID);
  });

  it("says Private room when its host shows no game", () => {
    expect(renderToStaticMarkup(<LockedRoomView room={{ lid: LID, game: null, inRoom: 1, size: 2, ageS: 0 }} />)).toContain("Private room");
  });

  it("counts minutes, then hours", () => {
    expect(runningText(tr, 0)).toBe("Open for 1 min");
    expect(runningText(tr, 59 * 60)).toBe("Open for 59 min");
    expect(runningText(tr, 2 * 3600 + 300)).toBe("Open for 2 h 5 min");
  });
});
