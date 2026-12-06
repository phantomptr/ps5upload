import { beforeEach, describe, expect, it, vi } from "vitest";

import { NET_CLOSE, netFailure, type InternetInvite } from "../lib/joinProtocol";
import { bridgeSocket, bridgeUrl, bridgeWhy } from "./bridgeSocket";

class FakeWs {
  static all: FakeWs[] = [];
  binaryType = "blob";
  sent: unknown[] = [];
  closed: Array<number | undefined> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWs.all.push(this);
  }
  send(d: unknown) {
    this.sent.push(d);
  }
  close(code?: number) {
    this.closed.push(code);
  }
  say(v: unknown) {
    this.onmessage?.({ data: typeof v === "string" || v instanceof ArrayBuffer ? v : JSON.stringify(v) });
  }
}

const FP = Array.from({ length: 32 }, (_, i) => (i * 3 + 11).toString(16).toUpperCase().padStart(2, "0")).join(":");
const INV: InternetInvite = { room: "Demo0Room0Not0Real0000", key: "0f".repeat(16), fp: FP, hub: "hub.example.com" };
const make = () => bridgeSocket("http://127.0.0.1:19113/", INV, { WebSocketImpl: FakeWs as unknown as typeof WebSocket });

describe("the app's own engine as a way to an internet invite", () => {
  beforeEach(() => {
    FakeWs.all = [];
  });

  it("asks the engine beside the app for the link's room, fingerprint and hub (never the key)", () => {
    expect(bridgeUrl("http://127.0.0.1:19113/")).toBe("ws://127.0.0.1:19113/api/join/bridge");
    expect(bridgeUrl("https://nas.example/ps5")).toBe("wss://nas.example/ps5/api/join/bridge");
    make();
    const ws = FakeWs.all[0];
    expect(ws.url).toBe("ws://127.0.0.1:19113/api/join/bridge");
    ws.onopen?.();
    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0] as string)).toEqual({ bridge: { v: 1, room: INV.room, fp: FP, hub: "hub.example.com" } });
    expect(String(ws.sent[0])).not.toContain(INV.key);
  });

  it("opens when the engine says so, then passes every message both ways unchanged", async () => {
    const s = make();
    const ws = FakeWs.all[0];
    const got: unknown[] = [];
    let opened = 0;
    s.onopen = () => opened++;
    s.onmessage = (e) => got.push(e.data);
    ws.onopen?.();
    ws.say({ bridge: "connecting" });
    expect(opened).toBe(0);
    expect(s.readyState).toBe(0);
    expect(() => s.send("early")).toThrow();
    ws.say({ bridge: "open", path: "internet", rtt_ms: 31 });
    expect(opened).toBe(1);
    expect(s.readyState).toBe(1);
    expect(await s.netPath()).toBe("internet");
    // Nothing of the bridge's own talk reached the session.
    expect(got).toEqual([]);
    ws.say('{"stage":"asking"}');
    const picture = new Uint8Array([1, 2, 3]).buffer;
    ws.say(picture);
    expect(got).toEqual(['{"stage":"asking"}', picture]);
    s.send('{"hello":{"name":"Ben"}}');
    expect(ws.sent[1]).toBe('{"hello":{"name":"Ben"}}');
    s.close();
    expect(ws.closed).toHaveLength(1);
    expect(s.readyState).toBe(3);
  });

  it("a try that failed closes with the reason a WebRTC try would", () => {
    const whys: Array<string | null> = [];
    for (const [said, want] of [
      [{ bridge: "failed", why: "no_direct", reason: "both_strict" }, "nd_both_strict"],
      [{ bridge: "failed", why: "no_direct", reason: "unknown" }, "no_direct"],
      [{ bridge: "failed", why: "no_direct" }, "no_direct"],
      [{ bridge: "failed", why: "no_room" }, "no_room"],
      [{ bridge: "failed", why: "room_full" }, "net_full"],
      [{ bridge: "failed", why: "too_many_seats" }, "too_many_seats"],
      [{ bridge: "failed", why: "mismatch" }, "mismatch"],
      [{ bridge: "failed", why: "hub" }, "no_hub"],
      [{ bridge: "failed", why: "busy" }, "no_hub"],
    ] as const) {
      FakeWs.all = [];
      const s = make();
      s.onclose = (e) => whys.push(netFailure(e));
      FakeWs.all[0].onopen?.();
      FakeWs.all[0].say(said);
      expect(whys[whys.length - 1]).toBe(want);
      expect(s.readyState).toBe(3);
    }
    expect(bridgeWhy("no_direct", "203.0.113.9")).toBe("no_direct");
  });

  it("an engine without the bridge (the socket just closes) is one more failed try, not a crash", () => {
    const s = make();
    let closed: CloseEvent | null = null;
    s.onclose = (e) => (closed = e);
    FakeWs.all[0].onclose?.({ code: 1006, reason: "" });
    expect(closed).not.toBeNull();
    expect(closed!.code).toBe(NET_CLOSE);
    expect(netFailure(closed)).toBe("no_hub");
  });

  it("the engine's socket closing after the open ends the session's socket with it", async () => {
    vi.useFakeTimers();
    const s = make();
    const codes: number[] = [];
    s.onclose = (e) => codes.push(e.code);
    FakeWs.all[0].onopen?.();
    FakeWs.all[0].say({ bridge: "open", path: "lan" });
    FakeWs.all[0].onclose?.({ code: 1000, reason: "" });
    expect(codes).toEqual([1000]);
    vi.useRealTimers();
  });
});
