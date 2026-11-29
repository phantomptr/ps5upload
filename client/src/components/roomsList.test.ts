import { describe, expect, it } from "vitest";
import { sameRow } from "./RoomsBrowserCore";
import { keepUnchanged, readRoomList, type RoomCard } from "../lib/room/rooms";
import { artBook, artImage } from "../lib/room/roomArt";
import type { RoomsSource } from "../lib/room/hubRooms";

// The Rooms list with many rooms (the website's Rooms page and the apps' Rooms tab): a refresh
// draws again only the cards that changed, and the covers cost one ask per list and one decode
// per game. scripts/perf-rooms-page.mjs measures the same in a browser.

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const id = (n: number, len: number) => Array.from({ length: len }, (_, i) => B64[(n * 7 + i * 13) % 64]).join("");
// A blur code: format 1, then 23 bytes.
const code = (g: number) => `AU${B64[g % 64]}${B64[(g * 5) % 64]}${"iIiI".repeat(7)}`;

/** The hub's list: `n` rooms of `games` games; `bump` rooms have one more player. */
const hubList = (n: number, games: number, bump: (i: number) => boolean = () => false, age = 60) =>
  readRoomList({
    proto: { min: 2, latest: 2 },
    rooms: Array.from({ length: n }, (_, i) => ({
      room: `${id(i, 18)}${String(i).padStart(4, "0")}`,
      name: `Room ${i}`,
      host: `Host ${i}`,
      tag: `t${i}`,
      game: { title: `Game ${i % games}`, id: null },
      art: id(1000 + (i % games), 10),
      proto: 2,
      ver: "13.0.8",
      slots: [bump(i) ? 2 : 1, 4],
      viewers: [0, 2],
      caps: ["rooms", "knock", "viewers"],
      pw: false,
      lang: "en",
      region: "na-west",
      age_s: age + i,
    })),
  }).rooms;

describe("a refresh of a long list", () => {
  it("keeps every card that did not change as the object it was", () => {
    const first = hubList(120, 40);
    expect(first).toHaveLength(120);
    // A minute later: the ages moved on (nothing shows them), two rooms have a new player.
    const later = keepUnchanged(first, hubList(120, 40, (i) => i === 3 || i === 77, 120));
    const changed = later.filter((c, i) => c !== first[i]).map((c) => c.name);
    expect(changed).toEqual(["Room 3", "Room 77"]);
    expect(later[3].inRoom).toBe(2);
    // Nothing changed: the very same list.
    expect(keepUnchanged(first, hubList(120, 40, () => false, 500))).toBe(first);
    // A room gone and one new: the new one is new, the rest kept.
    const fewer = keepUnchanged(first, hubList(121, 40).slice(1));
    expect(fewer.slice(0, 119).every((c, i) => c === first[i + 1])).toBe(true);
    expect(first).not.toContain(fewer[119]);
    // The first read: as it came.
    const fresh = hubList(3, 3);
    expect(keepUnchanged([], fresh)).toBe(fresh);
  });

  it("draws a row again only when what it shows changed", () => {
    const [card, other] = hubList(2, 2);
    const on = { ask: () => {}, details: () => {}, focus: () => {}, hide: () => {} };
    const row = { card, expected: { ms: 70, kind: "about" as const, tier: "playable" as const }, action: "ask" as const, dark: true, art: null, on };
    // The expected ping is worked out again on every draw: a new object, the same values.
    expect(sameRow(row, { ...row, expected: { ...row.expected } })).toBe(true);
    expect(sameRow({ ...row, expected: null }, { ...row, expected: null })).toBe(true);
    for (const next of [
      { ...row, card: other },
      { ...row, card: { ...card } as RoomCard },
      { ...row, expected: { ...row.expected, ms: 90 } },
      { ...row, expected: null },
      { ...row, action: "full" as const },
      { ...row, art: "data:image/bmp;base64,x" },
      { ...row, on: { ...on } },
    ]) {
      expect(sameRow(row, next)).toBe(false);
    }
  });
});

describe("the covers of a long list", () => {
  it("one ask per list for the games it lacks, none on a refresh, one picture per game", async () => {
    const cards = hubList(120, 40);
    const asked: string[] = [];
    const known = Object.fromEntries(cards.map((c, i) => [c.art!, code(i % 40)]));
    const fetchImpl = async (u: RequestInfo | URL) => {
      asked.push(String(u));
      const ids = (new URL(String(u)).searchParams.get("i") ?? "").split(",");
      return { status: 200, headers: new Headers(), json: async () => ({ art: Object.fromEntries(ids.map((i) => [i, known[i]])) }) } as unknown as Response;
    };
    let text: string | null = null;
    const book = artBook({ read: () => text, write: (t) => (text = t) });
    const hub: RoomsSource = { base: "https://hub.example", viaEngine: false };
    const got = await book.load(hub, cards.map((c) => c.art), { fetchImpl });
    expect(asked).toHaveLength(1);
    expect(new URL(asked[0]).searchParams.get("i")!.split(",")).toHaveLength(40);
    expect(Object.keys(got)).toHaveLength(40);
    await book.load(hub, hubList(120, 40, (i) => i % 9 === 0).map((c) => c.art), { fetchImpl });
    expect(asked).toHaveLength(1);
    // 120 cards, 40 games: the same picture (made once, kept) for each card of a game.
    const pictures = cards.map((c) => artImage(got[c.art!]));
    expect(new Set(pictures).size).toBe(40);
    expect(artImage(got[cards[0].art!])).toBe(pictures[40]);
  });
});
