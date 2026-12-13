// An app guest's last way to an internet invite: through the app's own engine
// (`GET /api/join/bridge`, engine join_net/bridge.rs), which joins the host's room as a WebRTC
// guest itself and passes the guest protocol through unchanged.
//
// Why: a web view cannot ask its router for a port; the engine can (UPnP, PCP / NAT-PMP). When
// the page's own WebRTC found no direct path (both routers strict, say), the engine's try offers
// the host an address this side's router opened, and that is enough for a host behind a strict
// router to get through. The picture then comes on the socket, as on the plain home-network one.
//
// To the race (pathRace) it is one more WebSocket-shaped try: it opens when the engine says
// `{"bridge":"open"}`, and a `{"bridge":"failed","why":…}` closes it with the same `net:<why>`
// close a WebRTC try ends with.

import { NET_CLOSE, type InternetInvite, type NetWhy } from "../lib/joinProtocol";
import { noDirectWhy, readReason } from "../lib/room/netWhy";
import type { NetPath } from "./netPath";
import type { JoinSocket } from "./rtcTransport";

/** The bridge route beside the app's engine. */
export function bridgeUrl(engineUrl: string): string {
  return `${engineUrl.replace(/^http/, "ws").replace(/\/$/, "")}/api/join/bridge`;
}

/** The engine's `why` for a try that failed, as the close a WebRTC try would end with. */
export function bridgeWhy(why: unknown, reason: unknown): NetWhy {
  switch (why) {
    case "no_direct":
      return noDirectWhy(readReason(reason) ?? "unknown");
    case "no_room":
      return "no_room";
    case "room_full":
      return "net_full";
    case "too_many_seats":
      return "too_many_seats";
    case "mismatch":
      return "mismatch";
    case "offer":
      return "offer";
    default:
      // `hub` (another hub than this engine's, or it can't be reached), `busy`, `bad`.
      return "no_hub";
  }
}

export interface BridgeOptions {
  WebSocketImpl?: typeof WebSocket;
  log?: (m: string) => void;
  /** "Play from here": the invite names no certificate; the engine says whose answered, and this is
   *  done before the socket opens (the hello proves this device for exactly that one). */
  onAnswerFp?: (fp: string) => Promise<void>;
}

/** One try through the app's engine at `engineUrl` for the invite `inv`. */
export function bridgeSocket(engineUrl: string, inv: InternetInvite, o: BridgeOptions = {}): JoinSocket & { netPath(): Promise<NetPath | null> } {
  const WS = o.WebSocketImpl ?? WebSocket;
  const log = o.log ?? (() => {});
  const closeEvent = (code: number, reason: string, wasClean: boolean): CloseEvent =>
    typeof CloseEvent === "undefined" ? ({ type: "close", code, reason, wasClean } as unknown as CloseEvent) : new CloseEvent("close", { code, reason, wasClean });

  class BridgeSocket implements JoinSocket {
    readyState = 0;
    onopen: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    onclose: ((e: CloseEvent) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    private ws: WebSocket | null = null;
    private path: NetPath | null = null;

    constructor() {
      let ws: WebSocket;
      try {
        ws = new WS(bridgeUrl(engineUrl));
      } catch {
        setTimeout(() => this.end(closeEvent(NET_CLOSE, "net:no_hub", false)), 0);
        return;
      }
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        ws.send(JSON.stringify({ bridge: { v: 1, room: inv.room, ...(inv.fp ? { fp: inv.fp } : { self: true }), ...(inv.hub ? { hub: inv.hub } : {}) } }));
      };
      ws.onmessage = (e: MessageEvent) => {
        if (this.readyState === 1) {
          this.onmessage?.(e);
          return;
        }
        if (this.readyState !== 0 || typeof e.data !== "string") return;
        let m: { bridge?: unknown; why?: unknown; reason?: unknown; path?: unknown; fp?: unknown };
        try {
          m = JSON.parse(e.data) as typeof m;
        } catch {
          return;
        }
        if (m.bridge === "open") {
          this.path = m.path === "lan" || m.path === "tailscale" || m.path === "internet" ? m.path : null;
          const open = () => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            log(`bridge: open (${this.path ?? "?"})`);
            this.onopen?.({ type: "open" } as Event);
          };
          const fp = inv.fp || (typeof m.fp === "string" ? m.fp : "");
          if (o.onAnswerFp) void o.onAnswerFp(fp).then(open, open);
          else open();
        } else if (m.bridge === "failed") {
          const why = bridgeWhy(m.why, m.reason);
          log(`bridge: failed: ${why}`);
          this.end(closeEvent(NET_CLOSE, `net:${why}`, false));
        }
      };
      ws.onerror = () => {
        // onclose follows.
      };
      ws.onclose = (e: CloseEvent) => {
        if (this.ws !== ws) return;
        // Before the open with nothing said: this engine has no bridge, or it is not running.
        this.end(this.readyState === 0 ? closeEvent(NET_CLOSE, "net:no_hub", false) : e);
      };
    }

    get binaryType(): string {
      return "arraybuffer";
    }
    set binaryType(_v: string) {
      // Always array buffers (what the session asks for).
    }

    async netPath(): Promise<NetPath | null> {
      return this.readyState === 1 ? this.path : null;
    }

    send(data: string | ArrayBufferLike | ArrayBufferView): void {
      if (this.readyState !== 1 || !this.ws) throw new Error("not open");
      this.ws.send(data as string);
    }

    close(code?: number, reason?: string): void {
      if (this.readyState === 3) return;
      const ws = this.ws;
      const wasOpen = this.readyState === 1;
      this.readyState = 3;
      this.ws = null;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close(code === undefined || code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason);
        } catch {
          // Already closing.
        }
      }
      const h = this.onclose;
      if (h) setTimeout(() => h(closeEvent(code ?? 1000, reason ?? "", wasOpen)), 0);
    }

    private end(e: CloseEvent): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const ws = this.ws;
      this.ws = null;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close();
        } catch {
          // Already closed.
        }
      }
      this.onclose?.(e);
    }
  }
  return new BridgeSocket();
}
