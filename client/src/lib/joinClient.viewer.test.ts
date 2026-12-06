// Viewers in Play Rooms, the guest's link (joinClient.ts): asking to watch, and the guarantee that
// a viewer's page sends nothing a player sends: no pad frame, no keyframe ask, no ready answer, no
// release, no voice unless the host lets them talk. The engine drops all of it anyway (join.rs
// "Viewers"); this page does not lean on that.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JoinClient, type JoinStage, type JoinStorage } from "./joinClient";
import type { JoinStatus, ViewerInfo } from "./joinProtocol";
import { IDLE_PAD, type PadState } from "./remotePlayStream";

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  bufferedAmount = 0;
  sent: Array<string | Uint8Array> = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(d: string | Uint8Array) {
    this.sent.push(d);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(v: unknown) {
    this.onmessage?.({ data: JSON.stringify(v) });
  }
  get texts() {
    return this.sent.filter((s): s is string => typeof s === "string").map((s) => JSON.parse(s) as Record<string, unknown>);
  }
  /** Every binary message: pad frames (0x01) and voice. */
  get frames() {
    return this.sent.filter((s): s is Uint8Array => typeof s !== "string");
  }
  /** What a player would send and a viewer must not. */
  get playerSends() {
    return [...this.frames, ...this.texts.filter((t) => "keyframe" in t || "ready" in t || "release" in t || "mic" in t)];
  }
}

class MemStorage implements JoinStorage {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

let now = 1_000_000;
let pad: PadState = { ...IDLE_PAD };
let stages: JoinStage[] = [];
let roles: Array<ViewerInfo | null> = [];
let storage: MemStorage;
let padReads = 0;

function client(extra: Partial<ConstructorParameters<typeof JoinClient>[0]> = {}) {
  return new JoinClient({
    url: "ws://h/api/join/ws",
    invite: "INVITE",
    name: "Vic",
    readPad: () => {
      padReads++;
      return pad;
    },
    onStage: (s) => stages.push(s),
    onViewer: (v) => roles.push(v),
    storage,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    now: () => now,
    raf: () => 0,
    cancelRaf: () => {},
    ...extra,
  });
}

function advance(ms: number) {
  for (let left = ms; left > 0; left -= 10) {
    const step = Math.min(10, left);
    now += step;
    vi.advanceTimersByTime(step);
  }
}

const last = () => FakeSocket.all[FakeSocket.all.length - 1];
const WATCHING = { paused: false, why: null, talk: false };

function watchNow(c: JoinClient, viewer: Record<string, unknown> = WATCHING) {
  c.start();
  last().open();
  last().say({ stage: "asking" });
  last().say({ stage: "joined", role: "viewer", player: 0, token: "tok-v", hevc: false, viewer, caps: ["viewers"] });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  stages = [];
  roles = [];
  pad = { ...IDLE_PAD };
  padReads = 0;
  storage = new MemStorage();
  now = 1_000_000;
});
afterEach(() => vi.useRealTimers());

describe("join client, watching", () => {
  it("asks to watch with the role in its hello", () => {
    const c = client({ role: "viewer", helloExtra: { caps: ["rooms", "viewers"] } });
    c.start();
    last().open();
    expect(last().texts[0]).toEqual({ hello: { caps: ["rooms", "viewers"], name: "Vic", invite: "INVITE", role: "viewer" } });
    // A player's hello says no role at all (an older engine reads none either way).
    const p = client();
    p.start();
    last().open();
    expect(last().texts[0]).toEqual({ hello: { name: "Vic", invite: "INVITE" } });
  });

  it("joins as a viewer: Player 0, no seat, and says so", () => {
    const c = client({ role: "viewer" });
    watchNow(c);
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 0, hevc: false });
    expect(c.viewer).toEqual({ ...WATCHING, askedSeat: false });
    expect(roles).toEqual([{ ...WATCHING, askedSeat: false }]);
  });

  it("sends no pad frame, keyframe ask, ready, release or voice while watching, whatever the page does", () => {
    const c = client({ role: "viewer" });
    watchNow(c);
    const ws = last();
    // Buttons held on a connected controller, for three seconds of frames and keepalives.
    pad = { ...IDLE_PAD, buttons: 1, lx: 20000 };
    advance(3000);
    c.sendPad(true);
    c.setNeutral(true);
    c.setNeutral(false);
    c.askKeyframe();
    expect(c.sendJson({ ready: true })).toBe(false);
    expect(c.sendJson({ release: 1 })).toBe(false);
    expect(c.sendJson({ keyframe: true })).toBe(false);
    expect(c.sendJson({ mic: "on" })).toBe(false);
    expect(c.sendBinary(new Uint8Array([6, 1, 2, 3]))).toBe(false);
    expect(ws.playerSends).toEqual([]);
    // The controller was not even read.
    expect(padReads).toBe(0);
    // What a viewer does send: the hello, pings, and chat.
    expect(c.sendJson({ chat: { text: "gg" } })).toBe(true);
    expect([...new Set(ws.texts.flatMap((t) => Object.keys(t)))].sort()).toEqual(["chat", "hello", "ping"]);
    // Leaving or closing the page sends no "let go" pad frame either.
    c.leave();
    expect(ws.frames).toEqual([]);
    expect(ws.texts[ws.texts.length - 1]).toEqual({ leave: 1 });
  });

  it("runs no controller loop or keepalive while watching, and starts them with a seat", () => {
    let frames = 0;
    let live = 0;
    const raf = (cb: () => void) => {
      live++;
      // The next frame comes 16 ms on (fake timers).
      return setTimeout(() => {
        live--;
        frames++;
        cb();
      }, 16) as unknown as number;
    };
    const cancelRaf = (id: number) => {
      clearTimeout(id);
      live = Math.max(0, live - 1);
    };
    const c = client({ role: "viewer", raf, cancelRaf });
    watchNow(c);
    const ws = last();
    frames = 0;
    // Watching: only the 1 s ping is left (no 100 ms keepalive, no frame loop).
    expect(vi.getTimerCount()).toBe(1);
    advance(3000);
    expect(frames).toBe(0);
    expect(live).toBe(0);
    expect(padReads).toBe(0);
    // Given a seat: the controller is read every frame and sent.
    ws.say({ role: { role: "player", player: 3, was: 0 } });
    advance(500);
    expect(frames).toBeGreaterThan(20);
    expect(padReads).toBeGreaterThan(20);
    expect(ws.frames.length).toBeGreaterThan(0);
    // Back to watching: both stop again.
    ws.say({ role: { role: "viewer", player: 0, was: 3 }, viewer: WATCHING });
    const at = frames;
    const reads = padReads;
    advance(1000);
    expect(frames).toBe(at);
    expect(padReads).toBe(reads);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("a player's page has no controller loop before it is in, either", () => {
    let frames = 0;
    const raf = (cb: () => void) => setTimeout(() => (frames++, cb()), 16) as unknown as number;
    const c = client({ raf, cancelRaf: (id) => clearTimeout(id) });
    c.start();
    last().open();
    last().say({ stage: "asking" });
    advance(1000);
    expect(frames).toBe(0);
    last().say({ stage: "joined", player: 2, token: "tok", hevc: false });
    advance(500);
    expect(frames).toBeGreaterThan(20);
    c.stop();
    const at = frames;
    advance(500);
    expect(frames).toBe(at);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stopping (the page goes away) sends no pad frame for a viewer", () => {
    const c = client({ role: "viewer" });
    watchNow(c);
    const ws = last();
    c.stop();
    expect(ws.frames).toEqual([]);
  });

  it("talks only when the host lets this viewer talk", () => {
    const c = client({ role: "viewer" });
    watchNow(c);
    const ws = last();
    ws.say({ viewer: { paused: false, why: null, talk: true } });
    expect(c.viewer?.talk).toBe(true);
    expect(c.sendJson({ mic: "on" })).toBe(true);
    expect(c.sendBinary(new Uint8Array([6, 1]))).toBe(true);
    // Still no pad, no keyframe ask.
    advance(1000);
    c.askKeyframe();
    expect(ws.frames.filter((f) => f[0] === 0x01)).toEqual([]);
    expect(ws.texts.some((t) => "keyframe" in t)).toBe(false);
    ws.say({ viewer: { paused: false, why: null, talk: false } });
    expect(c.sendJson({ mic: "on" })).toBe(false);
    expect(c.sendBinary(new Uint8Array([6, 1]))).toBe(false);
  });

  it("hears a pause and a resume", () => {
    const c = client({ role: "viewer" });
    watchNow(c);
    last().say({ viewer: { paused: true, why: "players", talk: false } });
    expect(c.viewer).toEqual({ paused: true, why: "players", talk: false, askedSeat: false });
    last().say({ viewer: { paused: true, why: "host", talk: false } });
    expect(c.viewer?.why).toBe("host");
    last().say({ viewer: { paused: false, why: null, talk: false } });
    expect(c.viewer?.paused).toBe(false);
    expect(roles.map((r) => r?.paused)).toEqual([false, true, true, false]);
    expect(last().playerSends).toEqual([]);
  });

  it("given a seat by the host, it plays at once on the same connection; moved back, it stops", () => {
    const moves: number[] = [];
    const c = client({ role: "viewer", onMoved: (p) => moves.push(p) });
    watchNow(c);
    const ws = last();
    ws.say({ role: { role: "player", player: 3, was: 0 } });
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 3, hevc: false });
    expect(c.viewer).toBeNull();
    expect(moves).toEqual([3]);
    // The pad goes out now: at once, on change and as a keepalive.
    expect(ws.frames.length).toBe(1);
    pad = { ...IDLE_PAD, buttons: 2 };
    c.sendPad(false);
    advance(300);
    expect(ws.frames.length).toBeGreaterThan(3);
    c.askKeyframe();
    expect(ws.texts.filter((t) => "keyframe" in t).length).toBe(1);
    expect(FakeSocket.all.length).toBe(1);

    // Back to watching (the engine took the controller off the console): nothing more goes.
    pad = { ...IDLE_PAD, buttons: 2 };
    ws.say({ role: { role: "viewer", player: 0, was: 3 }, viewer: WATCHING });
    expect(c.viewer).toEqual({ ...WATCHING, askedSeat: false });
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 0, hevc: false });
    expect(moves).toEqual([3, 0]);
    const n = ws.frames.length;
    advance(2000);
    c.sendPad(true);
    expect(ws.frames.length).toBe(n);
  });

  it("a player moved to watching by the host stops sending input", () => {
    const c = client();
    c.start();
    last().open();
    last().say({ stage: "joined", role: "player", player: 2, token: "tok", hevc: true });
    const ws = last();
    advance(300);
    expect(ws.frames.length).toBeGreaterThan(0);
    ws.say({ role: { role: "viewer", player: 0, was: 2 }, viewer: WATCHING });
    const n = ws.frames.length;
    pad = { ...IDLE_PAD, buttons: 4 };
    advance(1000);
    expect(ws.frames.length).toBe(n);
    expect(c.viewer).not.toBeNull();
  });

  it("follows the status when a role message was missed", () => {
    const c = client({ role: "viewer" });
    watchNow(c);
    const ws = last();
    ws.say({ status: { player: 2, state: "picking_user", role: "player", viewer: null } });
    expect(c.viewer).toBeNull();
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 2, hevc: false });
    ws.say({ status: { player: 0, state: "paused", role: "viewer", viewer: { paused: true, why: "host", talk: false } } });
    expect(c.viewer).toEqual({ paused: true, why: "host", talk: false, askedSeat: false });
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 0, hevc: false });
  });

  it("reads the status and the room from the one message the engine sends every second", () => {
    const seen: JoinStatus[] = [];
    const rooms: string[] = [];
    const c = client({ onStatus: (s) => seen.push(s), onRoom: (r) => rooms.push(r.name) });
    c.start();
    last().open();
    last().say({ stage: "joined", player: 2, token: "tok", hevc: false });
    last().say({ status: { player: 2, state: "picking_user", host: "Alex" }, room: { name: "Friday", players: [], viewers: [] } });
    expect(seen.map((s) => s.state)).toEqual(["picking_user"]);
    expect(rooms).toEqual(["Friday"]);
  });

  it("reconnects as a viewer with its token, still sending nothing", () => {
    const c = client({ role: "viewer" });
    watchNow(c);
    last().close();
    advance(300);
    const ws = last();
    expect(FakeSocket.all.length).toBe(2);
    ws.open();
    expect((ws.texts[0].hello as Record<string, unknown>).resume).toBe("tok-v");
    ws.say({ stage: "joined", role: "viewer", player: 0, token: "tok-v", hevc: false, viewer: { paused: true, why: "players", talk: false } });
    expect(c.viewer?.paused).toBe(true);
    advance(2000);
    expect(ws.playerSends).toEqual([]);
    // While reconnecting the stage keeps Player 0: nothing claims a seat.
    expect(stages.filter((s) => s.kind === "reconnecting").every((s) => s.kind === "reconnecting" && s.player === 0)).toBe(true);
  });

  it("a saved place resumes in the role the room has, whatever this page asked", () => {
    storage.setItem("ps5upload.join.token.INVITE", "tok-old");
    const c = client({ role: "viewer" });
    c.start();
    last().open();
    // Given a seat before the reload: the room says player, and the page plays.
    last().say({ stage: "joined", role: "player", player: 2, token: "tok-old", hevc: false });
    expect(c.viewer).toBeNull();
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 2, hevc: false });
  });

  it("leaves at once when an engine from before viewers lets it in as a player", () => {
    const c = client({ role: "viewer" });
    c.start();
    last().open();
    const ws = last();
    ws.say({ stage: "joined", player: 2, token: "tok", hevc: false });
    expect(stages[stages.length - 1]).toEqual({ kind: "refused", why: "no_viewers" });
    expect(ws.frames).toEqual([]);
    expect(ws.texts[ws.texts.length - 1]).toEqual({ leave: 1 });
    expect(storage.getItem("ps5upload.join.token.INVITE")).toBeNull();
  });

  it("asks the host for a seat and hears the answer", () => {
    const answers: Array<{ ok: boolean; why: string | null; retryS: number | null }> = [];
    const c = client({ role: "viewer", onSeatAsk: (a) => answers.push(a) });
    watchNow(c);
    expect(c.askSeat()).toBe(true);
    expect(last().texts[last().texts.length - 1]).toEqual({ seat_ask: true });
    last().say({ seat_ask: { ok: true, shown_s: 120 } });
    last().say({ seat_ask: { ok: false, why: "slow_down", retry_s: 20 } });
    last().say({ seat_ask: { ok: false, why: "full" } });
    // The host's "not now".
    last().say({ seat_ask: { ok: false, why: "not_now", retry_s: 25 } });
    expect(answers).toEqual([
      { ok: true, why: null, retryS: null },
      { ok: false, why: "slow_down", retryS: 20 },
      { ok: false, why: "full", retryS: null },
      { ok: false, why: "not_now", retryS: 25 },
    ]);
    // A player has nothing to ask.
    last().say({ role: { role: "player", player: 2, was: 0 } });
    expect(c.askSeat()).toBe(false);
  });

  it("says why a viewer was refused", () => {
    const c = client({ role: "viewer" });
    c.start();
    last().open();
    last().say({ stage: "refused", why: "no_viewers", role: "viewer" });
    expect(stages[stages.length - 1]).toEqual({ kind: "refused", why: "no_viewers" });
    const d = client({ role: "viewer" });
    d.start();
    last().open();
    last().say({ stage: "refused", why: "full", role: "viewer", allowed: 2, in: 2 });
    // (The size rides along; a viewer's "full" is said with the viewers' own words.)
    expect(stages[stages.length - 1]).toEqual({ kind: "refused", why: "full", allowed: 2 });
  });
});
