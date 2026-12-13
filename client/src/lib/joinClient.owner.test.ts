import { describe, expect, it, vi } from "vitest";

import { endText } from "../join/JoinView";
import { JoinClient } from "./joinClient";
import { readServerMessage } from "./joinProtocol";
import { IDLE_PAD } from "./remotePlayStream";

// "Play as me" on the guest page: the engine's `"role": "owner"` and its words.

const tr = ((_k: string, vars: Record<string, string | number> | undefined, en: string) =>
  Object.entries(vars ?? {}).reduce((s, [k, v]) => s.split(`{${k}}`).join(String(v)), en)) as unknown as Parameters<typeof endText>[0];

describe("owner role", () => {
  it("reads joined as the owner, with the host's name", () => {
    const m = readServerMessage(JSON.stringify({ stage: "joined", player: 0, token: "t", hevc: false, role: "owner", host: "Desk" }));
    expect(m).toMatchObject({ kind: "joined", owner: { host: "Desk" } });
    expect(m && "viewer" in m).toBe(false);
    const p = readServerMessage(JSON.stringify({ stage: "joined", player: 2, token: "t", hevc: false, role: "player" }));
    expect(p && "owner" in p).toBe(false);
  });

  it("an ended link and a refused one say what to do", () => {
    expect(readServerMessage(JSON.stringify({ bye: "ended" }))).toEqual({ kind: "bye", why: "ended" });
    expect(endText(tr, { kind: "ended", why: "ended" }, "Desk")).toContain("Play as me was ended in PS5Upload");
    expect(endText(tr, { kind: "refused", why: "key" }, "Desk", true, false, false, true)).toContain("another device already uses it");
    // A friend's expired invite still says the friend's words.
    expect(endText(tr, { kind: "refused", why: "key" }, "Desk")).toContain("Ask Desk for a new link");
  });
});

describe("owner on the join client", () => {
  it("plays at once as the owner (no ask), sends its controller, and the end forgets the place", () => {
    vi.useFakeTimers();
    const sockets: unknown[] = [];
    class Fake {
      static OPEN = 1;
      readyState = 0;
      binaryType = "blob";
      bufferedAmount = 0;
      sent: unknown[] = [];
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      send(d: unknown) {
        this.sent.push(d);
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    const store = new Map<string, string>();
    const stages: Array<{ kind: string; owner?: unknown; why?: string }> = [];
    const c = new JoinClient({
      url: "ws://h/api/join/ws",
      invite: "OWNERKEY",
      name: "Tesla",
      readPad: () => ({ ...IDLE_PAD, buttons: 1 }),
      onStage: (s) => stages.push(s as never),
      storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
      WebSocketImpl: Fake as unknown as typeof WebSocket,
      now: () => 1_000_000,
      raf: () => 0,
      cancelRaf: () => {},
    });
    c.start();
    const ws = sockets[0] as unknown as Fake;
    ws.readyState = 1;
    ws.onopen?.();
    ws.onmessage?.({ data: JSON.stringify({ stage: "joined", role: "owner", host: "Desk", player: 0, token: "tok-o", hevc: false }) });
    expect(stages.map((s) => s.kind)).toEqual(["connecting", "joined"]);
    expect(stages[1].owner).toEqual({ host: "Desk" });
    // Its controller goes out as a player's would.
    expect(ws.sent.some((d) => typeof d !== "string")).toBe(true);
    expect([...store.values()]).toContain("tok-o");
    ws.onmessage?.({ data: JSON.stringify({ bye: "ended" }) });
    expect(stages[stages.length - 1]).toEqual({ kind: "ended", why: "ended" });
    expect(store.size).toBe(0);
    c.stop();
    vi.useRealTimers();
  });
});
