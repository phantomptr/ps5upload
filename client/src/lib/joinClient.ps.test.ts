// The PS button on a friend's link (joinClient.ts, lib/psButton.ts): a tap let go before the next
// send still goes out and stays down long enough for the console (the TV's "Who's using this
// controller?" needs it), holding stays held, and a viewer sends none of it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JoinClient, type JoinStage, type JoinStorage } from "./joinClient";
import type { ViewerInfo } from "./joinProtocol";
import { IDLE_PAD, PadButton, type PadState } from "./remotePlayStream";
import { PS_LONG_PRESS_MS, PS_MIN_HOLD_MS } from "./psButton";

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

const PS = PadButton.PS;
const buttonsOf = (f: Uint8Array) => new DataView(f.buffer, f.byteOffset).getUint32(5, true);

function playNow(c: JoinClient) {
  c.start();
  last().open();
  last().say({ stage: "joined", player: 2, token: "tok-p", hevc: false });
}

describe("join client, the PS button", () => {
  it("a tap let go before the next send is still sent, held the shortest press, then let go", () => {
    const c = client();
    playNow(c);
    const ws = last();
    // The on-screen PS: down (the touch handler sends at once), up 3 ms later.
    pad = { ...IDLE_PAD, buttons: PS };
    c.sendPad(false);
    now += 3;
    pad = { ...IDLE_PAD };
    c.sendPad(false);
    const ps = ws.frames.map(buttonsOf);
    expect(ps[ps.length - 1] & PS).toBe(PS);
    // Down until PS_MIN_HOLD_MS from the press, then the keepalive sends it let go.
    advance(PS_MIN_HOLD_MS - 10);
    expect(buttonsOf(ws.frames[ws.frames.length - 1]) & PS).toBe(PS);
    advance(200);
    expect(buttonsOf(ws.frames[ws.frames.length - 1]) & PS).toBe(0);
  });

  it("two quick taps reach the console as two presses, not one", () => {
    const c = client();
    playNow(c);
    const ws = last();
    const from = ws.frames.length;
    pad = { ...IDLE_PAD, buttons: PS };
    c.sendPad(false);
    now += 5;
    pad = { ...IDLE_PAD };
    c.sendPad(false);
    // The second tap, 40 ms after the first, still inside the first one's shortest press.
    now += 35;
    pad = { ...IDLE_PAD, buttons: PS };
    c.sendPad(false);
    const ps = ws.frames.slice(from).map((f) => buttonsOf(f) & PS);
    expect(ps).toEqual([PS, 0, PS]);
  });

  it("held is held: every send carries it until it is let go (a long press)", () => {
    const c = client();
    playNow(c);
    const ws = last();
    pad = { ...IDLE_PAD, buttons: PS };
    c.sendPad(false);
    const from = ws.frames.length;
    advance(PS_LONG_PRESS_MS);
    const held = ws.frames.slice(from).map(buttonsOf);
    expect(held.length).toBeGreaterThan(5);
    expect(held.every((b) => (b & PS) === PS)).toBe(true);
    pad = { ...IDLE_PAD };
    c.sendPad(false);
    expect(buttonsOf(ws.frames[ws.frames.length - 1]) & PS).toBe(0);
  });

  it("✕ and PS go out together for the console's user question", () => {
    const c = client();
    playNow(c);
    pad = { ...IDLE_PAD, buttons: PadButton.CROSS };
    c.sendPad(false);
    expect(buttonsOf(last().frames[last().frames.length - 1])).toBe(PadButton.CROSS);
  });

  it("losing the focus lets go of PS at once", () => {
    const c = client();
    playNow(c);
    pad = { ...IDLE_PAD, buttons: PS };
    c.sendPad(false);
    pad = { ...IDLE_PAD };
    c.setNeutral(true);
    expect(buttonsOf(last().frames[last().frames.length - 1])).toBe(0);
  });

  it("a viewer sends no PS, whatever is held", () => {
    const c = client({ role: "viewer" });
    c.start();
    last().open();
    last().say({ stage: "joined", role: "viewer", player: 0, token: "tok-v", hevc: false, viewer: { paused: false, why: null, talk: false }, caps: ["viewers"] });
    pad = { ...IDLE_PAD, buttons: PS | PadButton.CROSS };
    c.sendPad(true);
    advance(1000);
    expect(last().frames).toEqual([]);
    expect(padReads).toBe(0);
  });
});
