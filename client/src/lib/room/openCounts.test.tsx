import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { openCountsText, RoomsOpenLineView } from "../../components/RoomsOpenLine";
import { ROOMS_NAV_ITEM, ROOMS_ROUTE } from "../../layout/navItems";
import { copyRoomsLink, listedPublic, RoomHeader, ROOMS_PAGE_URL } from "../../screens/Play/PlayRoom/RoomHeader";
import { readJoinState } from "../../screens/Play/playTogetherState";
import { installWindowStub } from "../../test-utils/storage";
import { OPEN_COUNTS_TTL_MS, openCounts, readOpenCounts, showOpenCounts } from "./openCounts";
import { readRoomList } from "./rooms";

// "Rooms open now: N public · M private" on Home and Play, the Rooms entry in the navigation, and
// a host's "Your room is listed in Rooms" with Copy link.

const res = (status: number, body: unknown) => ({ status, json: async () => body, headers: new Headers() }) as unknown as Response;
const html = (el: ReactElement) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);
const tr = ((_k: string, _v: Record<string, unknown> | undefined, f: string) => f) as never;
const card = (i: number) => ({ room: `${"R".repeat(21)}${i}`, name: `Room ${i}`, host: "Sam", tag: "4F2A", proto: 2, slots: [1, 4] });

describe("rooms open now", () => {
  it("counts the public list's first page and the hub's private total", () => {
    const pub = readRoomList({ rooms: [card(1), card(2), card(3)], next: null });
    const priv = readRoomList({ rooms: [], private: { rooms: 4, players: 9 } });
    expect(readOpenCounts(pub, priv)).toEqual({ public: 3, more: false, private: 4 });
    // more pages: "3+"
    expect(readOpenCounts(readRoomList({ rooms: [card(1), card(2), card(3)], next: 3 }), priv)?.more).toBe(true);
    // the hub not reached, rooms off, an old hub: nothing known, no line
    expect(readOpenCounts("unreachable", priv)).toBeNull();
    expect(readOpenCounts("off", priv)).toBeNull();
    // a hub before the private totals: its locked rows, else 0
    expect(readOpenCounts(pub, "old_hub")?.private).toBe(0);
  });

  it("shows only when some are open", () => {
    expect(showOpenCounts(null)).toBe(false);
    expect(showOpenCounts({ public: 0, more: false, private: 0 })).toBe(false);
    expect(showOpenCounts({ public: 0, more: false, private: 2 })).toBe(true);
    expect(showOpenCounts({ public: 1, more: false, private: 0 })).toBe(true);
  });

  it("the line links to the Rooms tab, and is hidden at 0 or unknown", () => {
    installWindowStub();
    const out = html(<RoomsOpenLineView counts={{ public: 3, more: false, private: 1 }} testId="home-rooms-open" />);
    expect(out).toContain("Rooms open now: 3 public · 1 private");
    expect(out).toContain(`href="${ROOMS_ROUTE}"`);
    expect(out).toContain('data-testid="home-rooms-open-link"');
    expect(openCountsText(tr, { public: 12, more: true, private: 0 })).toBe("Rooms open now: 12+ public · 0 private");
    expect(html(<RoomsOpenLineView counts={{ public: 0, more: false, private: 0 }} testId="x" />)).toBe("");
    expect(html(<RoomsOpenLineView counts={null} testId="x" />)).toBe("");
  });

  it("asks the engine's proxy for the two answers once a minute, shared by every screen", async () => {
    const asked: string[] = [];
    let t = 1_000_000;
    const o = {
      now: () => t,
      fetchImpl: (async (u: string) => {
        asked.push(u);
        return u.includes("only=locked") ? res(200, { rooms: [], private: { rooms: 2, players: 5 } }) : res(200, { rooms: [card(1)], next: null });
      }) as unknown as typeof fetch,
    };
    const engine = "http://127.0.0.1:19113";
    const [a, b] = await Promise.all([openCounts(engine, o), openCounts(engine, o)]);
    expect(a).toEqual({ public: 1, more: false, private: 2 });
    expect(b).toEqual(a);
    expect(asked.sort()).toEqual([`${engine}/api/join/rooms?free=1&proto=2`, `${engine}/api/join/rooms?locked=1&only=locked`]);
    t += OPEN_COUNTS_TTL_MS - 1;
    await openCounts(engine, o);
    expect(asked).toHaveLength(2);
    t += 1;
    await openCounts(engine, o);
    expect(asked).toHaveLength(4);
  });

  it("an engine that can't reach the hub: no line", async () => {
    const o = { fetchImpl: (async () => res(502, { error: "hub" })) as unknown as typeof fetch, wait: async () => {} };
    expect(await openCounts("http://127.0.0.1:1", o)).toBeNull();
  });
});

describe("Rooms in the navigation", () => {
  it("opens Play on its Rooms tab", () => {
    expect(ROOMS_NAV_ITEM.to).toBe("/rooms");
    expect(ROOMS_NAV_ITEM.key).toBe("rooms_title");
    expect(ROOMS_ROUTE).toBe("/play?mode=rooms");
  });
});

describe("a host's listed Public room", () => {
  const state = (over: Record<string, unknown> = {}) =>
    readJoinState({ open: true, guests: [], room: { name: "Couch chaos", visibility: "public", size: 4, listed: { state: "listed" }, ...over } });

  it("says it is listed in Rooms, with Copy link", () => {
    installWindowStub();
    const s = state();
    expect(listedPublic(s.room)).toBe(true);
    const out = html(<RoomHeader state={s} actions={{} as never} onClose={() => {}} onRules={() => {}} lang="en" now={Date.now()} />);
    expect(out).toContain("Your room is listed in Rooms");
    expect(out).toContain('data-testid="room-listed-copy"');
    expect(out).toContain('aria-label="Copy the link to the Rooms page"');
    expect(out).toContain('role="status"');
    // said once, not twice
    expect(out).not.toContain('data-testid="room-listed"');
  });

  it("not for a room that is not listed, locked, or not Public", () => {
    expect(listedPublic(state({ listed: { state: "listing" } }).room)).toBe(false);
    expect(listedPublic(state({ lock: true }).room)).toBe(false);
    expect(listedPublic(state({ visibility: "friends" }).room)).toBe(false);
    expect(listedPublic(state({ visibility: "private" }).room)).toBe(false);
  });

  it("copies the website's Rooms page", async () => {
    expect(ROOMS_PAGE_URL).toBe("https://ps5upload.phantomptr.com/rooms/");
    const got: string[] = [];
    expect(await copyRoomsLink(async (t) => (got.push(t), true))).toBe("copied");
    expect(got).toEqual([ROOMS_PAGE_URL]);
    expect(await copyRoomsLink(async () => false)).toBe("failed");
  });
});
