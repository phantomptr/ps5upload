import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { LockedRoomView, runningText } from "../../components/RoomCardView";
import { privateSummaryText } from "../../components/RoomsPrivate";
import { friendLids, readStatus } from "./hubRooms";
import { regionEstMs, type Region } from "./regions";
import {
  DEFAULT_QUERY,
  filterCount,
  matchesFilters,
  privateQueryString,
  privateSummary,
  queryString,
  readCard,
  readLocked,
  readRoomList,
  visibleLocked,
  type LockedRoom,
} from "./rooms";
import { saveRoomsTab, savedRoomsTab } from "./roomsTab";
import { installWindowStub, memoryStorage } from "../../test-utils/storage";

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

describe("the Public and Private tabs", () => {
  const rows: LockedRoom[] = [
    { lid: LID, game: null, inRoom: 1, size: 4, ageS: 60 },
    { lid: "F".repeat(16), game: null, inRoom: 4, size: 4, ageS: 60 },
  ];

  it("Public never asks for locked rows; Private asks for them alone", () => {
    for (const q of [DEFAULT_QUERY, { ...DEFAULT_QUERY, free: false }, { ...DEFAULT_QUERY, sort: "newest" as const }]) {
      expect(new URLSearchParams(queryString(q)).get("locked")).toBeNull();
      expect(new URLSearchParams(queryString(q)).get("only")).toBeNull();
    }
    expect(privateQueryString(0)).toBe("locked=1&only=locked");
    expect(privateQueryString(20)).toBe("locked=1&only=locked&page=20");
  });

  it("show every locked card but a friend's, whatever the Public tab's filters", () => {
    expect(visibleLocked(rows).map((l) => l.lid)).toEqual([LID, "F".repeat(16)]);
    expect(visibleLocked(rows, new Set([LID])).map((l) => l.lid)).toEqual(["F".repeat(16)]);
    // The lids come from the friends lookup: a friend's room shows in full in the friends group.
    const st = readStatus({ rooms: { [ROOM]: { listed: false, slots: [1, 4], proto: 2, lid: LID }, ["S".repeat(22)]: { slots: [1, 4], lid: "bad" } } });
    expect(st.rooms[ROOM].lid).toBe(LID);
    expect(st.rooms["S".repeat(22)].lid).toBeNull();
    expect(visibleLocked(rows, friendLids(st)).map((l) => l.lid)).toEqual(["F".repeat(16)]);
  });

  it("count the private games from the hub's total, or from the rows of an older hub", () => {
    const l = readRoomList({ rooms: [{ lid: LID, locked: true, slots: [1, 4] }], private: { rooms: 12, players: 31 } });
    expect(l.private).toEqual({ rooms: 12, players: 31 });
    expect(privateSummary(l, l.locked)).toEqual({ rooms: 12, players: 31 });
    // A hub before the count: what the tab has read.
    const old = readRoomList({ rooms: [{ room: ROOM, name: "Couch chaos", proto: 2, slots: [1, 4] }, ...rows.map((r) => ({ lid: r.lid, locked: true, slots: [r.inRoom, r.size] }))] });
    expect(old.private).toBeNull();
    expect(privateSummary(old, old.locked)).toEqual({ rooms: 2, players: 5 });
    expect(privateSummary(null, [])).toEqual({ rooms: 0, players: 0 });
    // Nothing that is not two counts.
    for (const bad of [{ rooms: "3", players: 1 }, { rooms: 3 }, [3, 1], 7, null]) expect(readRoomList({ rooms: [], private: bad }).private).toBeNull();
    expect(readRoomList({ rooms: [], private: { rooms: -2.5, players: 4.9 } }).private).toEqual({ rooms: 0, players: 4 });
  });

  it("say it in one line, one and many", () => {
    expect(privateSummaryText(tr, { rooms: 3, players: 7 })).toBe("3 private games running now · 7 players");
    expect(privateSummaryText(tr, { rooms: 1, players: 1 })).toBe("1 private game running now · 1 player");
    expect(privateSummaryText(tr, { rooms: 2, players: 2 })).toBe("2 private games running now · 2 players");
    expect(privateSummaryText(tr, { rooms: 1, players: 2 })).toBe("1 private game running now · 2 players");
    expect(privateSummaryText(tr, { rooms: 0, players: 0 })).toBe("0 private games running now · 0 players");
  });

  it("remember the tab on this device, Public by default and when storage fails", () => {
    const store = installWindowStub();
    try {
      expect(savedRoomsTab()).toBe("public");
      saveRoomsTab("private");
      expect(savedRoomsTab()).toBe("private");
      expect(store.getItem("ps5upload.rooms.tab")).toBe("private");
      store.setItem("ps5upload.rooms.tab", "nonsense");
      expect(savedRoomsTab()).toBe("public");
      // Storage that throws (a private window, blocked site data): Public, and no throw.
      const boom = () => {
        throw new Error("blocked");
      };
      vi.stubGlobal("window", { localStorage: { ...memoryStorage(), getItem: boom, setItem: boom } });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(savedRoomsTab()).toBe("public");
      expect(() => saveRoomsTab("private")).not.toThrow();
      warn.mockRestore();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the Public tab's filters", () => {
  it("count what is on, for Filters on (N)", () => {
    expect(filterCount(DEFAULT_QUERY)).toBe(0);
    expect(0 < filterCount(DEFAULT_QUERY)).toBe(false);
    expect(filterCount({ ...DEFAULT_QUERY, near: true })).toBe(1);
    expect(filterCount({ ...DEFAULT_QUERY, near: true, nopw: true, lang: "de", game: " astro ", free: false, watch: true, open: true })).toBe(7);
    // A blank search and the version filter (on by default) are no filter.
    expect(filterCount({ ...DEFAULT_QUERY, game: "   ", compatible: false })).toBe(0);
  });

  it("Close to you sends the same near=1 as before, so the hub's meaning holds for every app", () => {
    expect(new URLSearchParams(queryString({ ...DEFAULT_QUERY, near: true })).get("near")).toBe("1");
    expect(new URLSearchParams(queryString(DEFAULT_QUERY)).get("near")).toBeNull();
  });

  it("Close to you keeps the same region and neighbours (about 70 ms or less), nothing farther", () => {
    const card = (region: Region) => ({ game: null, inRoom: 1, size: 4, pw: false, lang: null, region, proto: 2 });
    const q = { ...DEFAULT_QUERY, near: true };
    expect(matchesFilters(card("eu-west"), q, "eu-west")).toBe(true);
    expect(matchesFilters(card("eu-east"), q, "eu-west")).toBe(true);
    expect(regionEstMs("eu-west", "eu-east")).toBeLessThanOrEqual(70);
    expect(matchesFilters(card("na-east"), q, "eu-west")).toBe(false);
    expect(regionEstMs("eu-west", "na-east")).toBeGreaterThan(70);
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
