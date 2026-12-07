import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../../test-utils/storage";
import { guestStatusText } from "../PlayTogether";
import { joinApi, readJoinState, type JoinGuest } from "../playTogetherState";
import { controllerButton, pickLine, PlayerPick } from "./PlayerPick";
import { RoomHeader } from "./RoomHeader";
import type { RoomActions } from "./useRoomActions";

// Quick Play rooms (2026-12): players pick on the PS5's own picker; the host does nothing by
// default and can take a controller back.
const tr = ((_k: string, vars: Record<string, string | number> | undefined, f: string) =>
  f.replace(/\{(\w+)\}/g, (m, k: string) => (vars && k in vars ? String(vars[k]) : m))) as Parameters<typeof pickLine>[0];

const guest = (row: Record<string, unknown>): JoinGuest =>
  readJoinState({ open: true, guests: [{ id: 7, name: "Alex", player: 2, state: "picking_user", ...row }] }).guests[0];

const actions = {
  takeBack: vi.fn(async () => true),
  giveBack: vi.fn(async () => true),
  takeBackAll: vi.fn(async () => true),
  retryPick: vi.fn(async () => true),
} as unknown as RoomActions;

beforeEach(() => installWindowStub());
afterEach(() => vi.unstubAllGlobals());

describe("a player's card: one line about their controller", () => {
  it("reads pick, picked_user, queue_pos, leftover and the room's host_fix / users_full", () => {
    const s = readJoinState({
      open: true,
      host_fix: { user: "PhantomPtr" },
      users_full: true,
      guests: [{ id: 7, name: "Alex", player: 2, state: "playing", pick: "playing", picked_user: { id: 9, name: null }, host_picks: 2 }],
    });
    expect(s.hostFix).toEqual({ user: "PhantomPtr" });
    expect(s.usersFull).toBe(true);
    expect(s.guests[0]).toMatchObject({ pick: "playing", pickedUser: { id: 9, name: null }, hostPicks: 2 });
    // An older engine: nothing of it.
    const old = readJoinState({ open: true, guests: [{ id: 1, name: "B", player: 2, state: "playing", pick: "weird" }] });
    expect(old.hostFix).toBeNull();
    expect(old.usersFull).toBe(false);
    expect(old.guests[0].pick).toBeNull();
  });

  it("each pick in words", () => {
    const line = (row: Record<string, unknown>) => pickLine(tr, guest(row), "Alex");
    expect(line({ pick: "picking" })).toBe("Alex is choosing who they are on the PS5…");
    expect(line({ pick: "queued", queue_pos: 1 })).toBe("Alex is waiting their turn.");
    expect(line({ pick: "queued", queue_pos: 2 })).toBe("Alex is waiting their turn (#2).");
    expect(line({ pick: "playing", picked_user: { id: 9, name: null } })).toBe("Alex plays as a Quick Play guest.");
    expect(line({ pick: "playing", picked_user: { id: 9, name: "Sam" } })).toBe("Alex plays as Sam.");
    expect(line({ pick: "user", plays_as: { id: 3, name: "User1" } })).toBe("Alex plays as User1.");
    // The engine gave them a free user by itself (no picker): said so, Take back and Give a PS5 user stay.
    expect(line({ pick: "user", plays_as: { id: 3, name: "User1" }, auto_given: true })).toBe("Alex plays as User1 (given automatically).");
    const auto = renderToStaticMarkup(
      <MemoryRouter>
        <PlayerPick addr="10.0.0.2" guest={guest({ pick: "user", plays_as: { id: 3, name: "User1" }, auto_given: true })} guests={[]} users={null} name="Alex" actions={actions} />
      </MemoryRouter>,
    );
    expect(auto).toContain('data-testid="pt-player-take-back"');
    expect(auto).toContain('data-testid="pt-player-give-user"');
    expect(line({ pick: "user", plays_as: { id: 3, name: "Guest 2" }, leftover: true })).toBe("Alex plays as Guest 2 (left free by an earlier player).");
    expect(line({ pick: "host_pick" })).toBe("Alex picked your profile. PS5Upload put their controller back; they're choosing again.");
    expect(line({ pick: "taken_user" })).toBe("Alex picked a user someone else is using. PS5Upload put their controller back; they're choosing again.");
    expect(line({ pick: "stopped" })).toBe("Alex picked your profile 3 times. Their controller is off until you give it back.");
    expect(line({ pick: "taken_back" })).toBe("You took Alex's controller back. They can still watch.");
    expect(line({ pick: "timed_out" })).toBe("Alex hasn't picked yet.");
    expect(line({ pick: "stream_seat" })).toBeNull();
    expect(line({})).toBeNull();
  });

  it("the status chip: waiting, or no controller", () => {
    expect(guestStatusText(tr, guest({ pick: "queued" }))).toBe("Waiting");
    expect(guestStatusText(tr, guest({ pick: "taken_back" }))).toBe("No controller");
    expect(guestStatusText(tr, guest({ pick: "picking" }))).toBe("Picking a user on the TV");
  });

  it("Take back controller while they have one; Give controller back once it's off", () => {
    expect(controllerButton(guest({ pick: "picking" }))).toBe("take");
    expect(controllerButton(guest({ pick: "playing", state: "playing" }))).toBe("take");
    expect(controllerButton(guest({ pick: "stopped" }))).toBe("give");
    expect(controllerButton(guest({ pick: "taken_back" }))).toBe("give");
    expect(controllerButton(guest({ pick: "stream_seat", stream_seat: true, player: 1 }))).toBeNull();
    expect(controllerButton(guest({}))).toBeNull();
    expect(controllerButton(guest({ pick: "playing", state: "left" }))).toBeNull();
  });

  it("the card: one line, one button, and the optional user list folded", () => {
    const html = (row: Record<string, unknown>) =>
      renderToStaticMarkup(<PlayerPick addr="a" guest={guest(row)} guests={[guest(row)]} users={[]} name="Alex" actions={actions} />);
    const playing = html({ state: "playing", pick: "playing", picked_user: { id: 9, name: null } });
    expect(playing).toContain("Alex plays as a Quick Play guest.");
    expect(playing).toContain('data-testid="pt-player-take-back"');
    expect(playing).not.toContain('data-testid="pt-player-give-back"');
    expect(playing).toContain("Give a PS5 user instead");
    expect(playing).not.toContain('data-testid="pt-player-assign"');
    const off = html({ pick: "taken_back" });
    expect(off).toContain('data-testid="pt-player-give-back"');
    expect(off).not.toContain('data-testid="pt-player-take-back"');
    const late = html({ pick: "timed_out" });
    expect(late).toContain('data-testid="pt-player-retry-pick"');
    expect(late).toContain('data-testid="pt-player-take-back"');
    // An older engine's player waiting for a user: the list, as before.
    expect(html({ wait_profile: true, wait_why: "none" })).toContain('data-testid="pt-player-assign"');
  });

  it("take back, give back, take back all and retry go to their routes", async () => {
    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push([url, init?.body ? JSON.parse(String(init.body)) : null]);
        if (url.includes("give_back")) return new Response(JSON.stringify({ error: "not_player" }), { status: 409 });
        return new Response(JSON.stringify({ ok: true, open: true, guests: [] }), { status: 200 });
      }),
    );
    expect((await joinApi.takeBack("10.0.0.2", 7)).state).toBeTruthy();
    expect(calls[0]).toEqual([expect.stringMatching(/\/api\/join\/take_back$/), { addr: "10.0.0.2", id: 7 }]);
    expect(await joinApi.giveBack("10.0.0.2", 7)).toEqual({ error: "not_player" });
    expect(calls.some(([u, b]) => /\/api\/join\/give_back$/.test(u) && JSON.stringify(b) === JSON.stringify({ addr: "10.0.0.2", id: 7 }))).toBe(true);
    await joinApi.takeBackAll("10.0.0.2");
    expect(calls.some(([u, b]) => /\/api\/join\/take_back_all$/.test(u) && JSON.stringify(b) === JSON.stringify({ addr: "10.0.0.2" }))).toBe(true);
    await joinApi.retryPick("10.0.0.2", 7);
    expect(calls.some(([u]) => /\/api\/join\/retry_pick$/.test(u))).toBe(true);
  });

  it("Take back all controllers: in the room's menu only while someone has one", () => {
    const head = (guests: Array<Record<string, unknown>>) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <RoomHeader state={readJoinState({ open: true, guests })} actions={actions} onClose={() => {}} onRules={() => {}} lang="en" now={0} />
        </MemoryRouter>,
      );
    expect(head([{ id: 7, name: "Alex", player: 2, state: "playing", pick: "playing" }])).toContain('aria-label="More room actions"');
    expect(head([{ id: 7, name: "Alex", player: 2, state: "picking_user", pick: "taken_back" }])).not.toContain('aria-label="More room actions"');
  });
});
