import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installWindowStub } from "../../test-utils/storage";
import { readJoinState } from "./playTogetherState";
import { closeEndedRoom, restartRoom, StreamEndedCard } from "./StreamEndedCard";

// The host's stream ended while their room was open (engine `stream_end`): the Play screen says
// why and offers Restart with the same settings or Close room; nothing starts again by itself.

const END = { reason: "host_pick", player: 2, name: "Alex", s: 4, code: "K7M2QX", room_open: true };

beforeEach(() => installWindowStub());
afterEach(() => vi.unstubAllGlobals());

describe("stream_end on GET /api/join", () => {
  it("is read with the room open and after it closed by itself; absent is null", () => {
    expect(readJoinState({ open: true, stream_end: END }).streamEnd).toEqual({
      reason: "host_pick",
      player: 2,
      name: "Alex",
      s: 4,
      code: "K7M2QX",
      roomOpen: true,
    });
    expect(readJoinState({ open: false, stream_end: { reason: "ended", s: 70, room_open: false } }).streamEnd).toMatchObject({
      reason: "ended",
      player: null,
      roomOpen: false,
    });
    expect(readJoinState({ open: true }).streamEnd).toBeNull();
  });
});

describe("StreamEndedCard", () => {
  const card = (reason: "host_pick" | "ended", isPublic = false) =>
    renderToStaticMarkup(
      <StreamEndedCard isPublic={isPublic} end={{ ...readJoinState({ stream_end: { ...END, reason } }).streamEnd! }} onRestart={async () => null} onCloseRoom={async () => {}} />,
    );

  it("says a player picked the host's profile, or just that the stream ended", () => {
    const pick = card("host_pick");
    expect(pick).toContain('data-testid="rp-stream-ended"');
    expect(pick).toContain("Your stream ended: a player picked your profile on the PS5, and the PS5 stops Remote Play when that happens.");
    expect(pick).toContain("Restart with the same settings");
    expect(pick).toContain('data-testid="rp-stream-ended-close"');
    expect(card("ended")).toContain("Your stream ended while your room was open.");
  });

  it("says a room was Public before Restart opens it to everyone again", () => {
    expect(card("ended", true)).toContain("Public: Anyone can find it in Rooms");
    expect(card("ended")).not.toContain("Public");
  });

  /** The engine: /api/join/restart answers `restart` (null: ok), the rest a room state. */
  const engine = (restart: string | null, order: string[]) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const p = new URL(url, "http://e").pathname;
        order.push(p);
        if (p === "/api/join/restart")
          return new Response(JSON.stringify(restart ? { error: restart } : { ok: true, session: 1 }), { status: restart ? 409 : 200 });
        return new Response(JSON.stringify({ open: true, invite: p.includes("invite") ? { url: "http://x/join#i=a", code: "K7M2QX" } : null }), {
          status: 200,
        });
      }),
    );
  const page = (order: string[]) => ({
    attach: vi.fn(async () => void order.push("attach")),
    start: vi.fn(async () => void order.push("start")),
  });

  it("Restart asks the engine to start the last session again, joins it, then opens the room and its invite", async () => {
    const order: string[] = [];
    engine(null, order);
    const r = await restartRoom("10.0.0.2", page(order));
    expect(order.slice(0, 3)).toEqual(["/api/join/restart", "attach", "/api/join/open"]);
    expect(order).toContain("/api/join/invite");
    expect(r.state?.open).toBe(true);
    expect(r.error).toBeNull();
  });

  it("with nothing for the engine to start from, this page's Start, then the room", async () => {
    for (const why of ["no_start", "no_keys"]) {
      const order: string[] = [];
      engine(why, order);
      await restartRoom("10.0.0.2", page(order));
      expect(order.slice(0, 3)).toEqual(["/api/join/restart", "start", "/api/join/open"]);
    }
  });

  it("too many restarts: nothing starts, the card says so", async () => {
    const order: string[] = [];
    engine("too_many", order);
    expect(await restartRoom("10.0.0.2", page(order))).toEqual({ state: null, error: "too_many" });
    expect(order).toEqual(["/api/join/restart"]);
  });

  it("Restart stops when the stream went away before the room opens", async () => {
    const order: string[] = [];
    engine(null, order);
    expect((await restartRoom("10.0.0.2", { ...page(order), alive: () => false })).state).toBeNull();
    expect(order).not.toContain("/api/join/open");
  });

  it("Close room posts /api/join/close for that console", async () => {
    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push([new URL(url, "http://e").pathname, init?.body ? JSON.parse(String(init.body)) : null]);
        return new Response(JSON.stringify({ open: false }), { status: 200 });
      }),
    );
    const s = await closeEndedRoom("10.0.0.2");
    expect(calls).toEqual([["/api/join/close", { addr: "10.0.0.2" }]]);
    expect(s?.streamEnd).toBeNull();
  });
});
