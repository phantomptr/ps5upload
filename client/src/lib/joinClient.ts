// Play Together (#641), the guest's side: one friend's link to the host's engine
// (/api/join/ws). It asks to join, plays as Player N, and keeps that place through a network
// blip: a dropped socket reconnects on its own (250 ms, doubling to 4 s) with the resume token,
// for as long as the host keeps the place (60 s). The host stopping playing keeps it too: the
// guest waits (and reconnects) for 60 s for the host to start again. The token lives in
// sessionStorage, never in the address.
//
// Input: the pad is sent when it changes (checked every animation frame) and at least every
// 100 ms; let go (neutral) while the page is hidden or loses the focus; never while the socket
// is down.
//
// Viewers (13.0.8, engine join.rs "Viewers"): a guest who watches and hears with no seat. While
// this guest is one, nothing a player sends leaves this file: no pad frame (the controller is
// not even read), no keyframe ask, no ready answer, no release, and no voice unless the host
// lets them talk. The engine drops all of it anyway; this does not lean on that.

import {
  backoffMs,
  encodePadFrame,
  HOST_RESTART_WINDOW_MS,
  netFailure,
  readServerMessages,
  RESUME_WINDOW_MS,
  type ByeWhy,
  type CommsMsg,
  type CommsRefused,
  type EngineChatLine,
  type GuestRoom,
  type VoiceStateMsg,
  type JoinStatus,
  type NetWhy,
  type TrackMedia,
  type RefuseWhy,
  type ServerMessage,
  type ViewerInfo,
} from "./joinProtocol";
import { IDLE_PAD, type PadState } from "./remotePlayStream";
import { PressLatch } from "./psButton";
import { samePad } from "./padClient";

export type JoinStage =
  | { kind: "connecting" }
  /** Waiting for the host to allow this guest. */
  | { kind: "asking" }
  /** `owner`: "Play as me", the host's own private link: this device plays as the host (their
   *  name, when the engine said it). */
  | { kind: "joined"; player: number; hevc: boolean; owner?: { host: string | null } }
  /** The socket dropped; trying again until `deadline` (ms, the client's clock). `hostStopped`:
   *  the host stopped playing, and the guest waits for them to start again. */
  | { kind: "reconnecting"; player: number; attempt: number; deadline: number; hostStopped?: boolean }
  | { kind: "refused"; why: RefuseWhy; triesLeft?: number | null; suggest?: string | null; allowed?: number; waitS?: number }
  /** `gave_up`: the place was lost (60 s without the host); `lost`: never got in; `left`: Leave;
   *  a NetWhy: an internet invite's connection could not be made (join/rtcTransport). */
  | { kind: "ended"; why: ByeWhy | "gave_up" | "lost" | "left" | NetWhy };

type Timer = ReturnType<typeof setTimeout>;

export interface JoinStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export interface JoinClientOptions {
  url: string;
  invite: string | null;
  /** A short code typed instead of an invite (`{"hello": {"code": …}}`). */
  code?: string | null;
  name: string;
  /** The pad this device is now (gamepads + on-screen controller). */
  readPad: () => PadState;
  onStage: (s: JoinStage) => void;
  onStatus?: (s: JoinStatus) => void;
  /** Round trip measured by this page's own pings, in ms. */
  onRtt?: (ms: number) => void;
  onFrame?: (data: ArrayBuffer) => void;
  /** The session's codec, and its video track when the pictures come on one (an internet socket
   *  that has it, and the engine said `track`); null: they come on the socket. */
  onCodec?: (hevc: boolean, track: TrackMedia | null, audio?: boolean) => void;
  onRumble?: (strong: number, weak: number) => void;
  onLight?: (rgb: [number, number, number]) => void;
  /** The picture's numbers (drawn, dropped, stalls…), sent to the host every STATS_EVERY_PINGS
   *  pings as `{"stats": …}` so the host's panel can say how the picture looks here. */
  readStats?: () => Record<string, unknown> | null;
  /** More for the hello (Play Rooms: `device`, `proto`, `caps`, a LAN `knock`). */
  helloExtra?: Record<string, unknown>;
  /** Still more, read as each socket opens ("Play from another device": the proof for the
   *  certificate this connection's answer carried). */
  helloMore?: () => Record<string, unknown>;
  /** "Play from another device" (engine join_self.rs): `{"self": …}`, `{"self_start": …}` and
   *  `{"self_remembered": …}` as they came. */
  onSelf?: (m: Record<string, unknown>) => void;
  /** Ask to watch, not to play (`"role": "viewer"` in the hello). Only for a host whose engine
   *  lists `"viewers"`: an older one would let this guest in as a player (then this leaves). */
  role?: "viewer";
  /** This guest's viewer state whenever it changes; null: they have a seat. */
  onViewer?: (v: ViewerInfo | null) => void;
  /** The host moved this guest: to Player `player`, or to watching (0). */
  onMoved?: (player: number) => void;
  /** The answer to this viewer's ask for a seat. */
  onSeatAsk?: (a: { ok: boolean; why: string | null; retryS: number | null }) => void;
  /** The host gave this device a friend pass (`joined.friend`): proof, next time, that it played
   *  there before. */
  onFriendPass?: (pass: string) => void;
  /** Play Rooms messages (design 10.2). */
  onRoom?: (room: GuestRoom) => void;
  onChat?: (m: EngineChatLine) => void;
  onChatHistory?: (lines: EngineChatLine[]) => void;
  onVoiceState?: (m: VoiceStateMsg) => void;
  onMuted?: (m: { voice: boolean; chat: boolean }) => void;
  onComms?: (m: CommsMsg) => void;
  onCommsRefused?: (m: CommsRefused) => void;
  onReady?: (leftS: number) => void;
  /** A voice bundle (binary 0x0B). */
  onVoice?: (data: ArrayBuffer) => void;
  /** Where the resume token is kept (sessionStorage by default; null: nowhere). */
  storage?: JoinStorage | null;
  /** Tests: a fake socket and clock. */
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
  raf?: (cb: () => void) => number;
  cancelRaf?: (id: number) => void;
}

/** sessionStorage, when this page has one it may use. */
function defaultStorage(): JoinStorage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

/** Where the token for an invite is kept. */
export const tokenKey = (invite: string | null) => `ps5upload.join.token.${invite ?? "app"}`;

/** "Play from another device": how long the device waits for Play at home (a code's own life). */
export const SELF_WAIT_MS = 10 * 60_000;
/** Keepalive: the pad is sent at least this often (the helper goes neutral after 400 ms). */
export const KEEPALIVE_MS = 100;
/** No message for this long while joined (status and pong come every second): the link is dead. */
export const SILENCE_MS = 3500;
/** Waiting for the host past the window this much longer, the engine's own answer not come: give up. */
export const HOST_WAIT_SLACK_MS = 5000;
/** The picture's report goes with every this-many pings (one a second): every 2 s. */
export const STATS_EVERY_PINGS = 2;

export class JoinClient {
  private ws: WebSocket | null = null;
  private stage: JoinStage = { kind: "connecting" };
  private token: string | null = null;
  private player = 0;
  private seq: number;
  private last: PadState = { ...IDLE_PAD };
  private lastSent = 0;
  private neutral = false;
  /** PS held a moment after a quick tap. */
  private psLatch = new PressLatch();
  private stopped = false;
  private attempt = 0;
  private deadline = 0;
  private raf = 0;
  /** The controller loop (rAF) and keepalive are running: see `syncInput`. */
  private inputOn = false;
  private keepalive: Timer | null = null;
  private pinger: Timer | null = null;
  private retry: Timer | null = null;
  private lastHeard = 0;
  /** The host stopped playing: the place waits for them until `deadline`. */
  private hostAway = false;
  /** Watching (no seat): what the engine last said; null: a player. */
  private watch: ViewerInfo | null = null;
  /** This socket's hello came with a saved place: the room says what this guest is. */
  private resumed = false;
  private readonly now: () => number;
  private readonly storage: JoinStorage | null;
  private readonly WS: typeof WebSocket;

  constructor(private o: JoinClientOptions) {
    this.now = o.now ?? (() => Date.now());
    this.storage = o.storage === undefined ? defaultStorage() : o.storage;
    this.WS = o.WebSocketImpl ?? WebSocket;
    // Monotonic across page reloads too: frames go out far slower than the clock's 1000/s.
    this.seq = this.now() >>> 0;
    try {
      this.token = this.storage?.getItem(this.key) ?? null;
    } catch {
      this.token = null;
    }
  }

  /** Where this place's token is kept. */
  private get key(): string {
    return tokenKey(this.o.invite ?? this.o.code ?? null);
  }

  get current(): JoinStage {
    return this.stage;
  }

  /** The socket now (an internet invite's transport says which way it goes: join/pathRace). */
  get socket(): WebSocket | null {
    return this.ws;
  }

  /** This guest's viewer state while they watch; null: they have (or ask for) a seat. */
  get viewer(): ViewerInfo | null {
    return this.watch;
  }

  private setViewer(v: ViewerInfo | null): void {
    const was = this.watch;
    this.watch = v;
    this.syncInput();
    if (was === v || (was && v && was.paused === v.paused && was.why === v.why && was.talk === v.talk && was.askedSeat === v.askedSeat)) return;
    this.o.onViewer?.(v);
  }

  /** The host moved this guest between a seat and watching, on this connection. */
  private moved(player: number, viewer: ViewerInfo | null): void {
    const change = !!viewer !== !!this.watch;
    this.player = player;
    this.setViewer(viewer);
    if (this.stage.kind === "joined" && this.stage.player !== player) this.setStage({ ...this.stage, player });
    if (!change) return;
    this.o.onMoved?.(player);
    // A seat: the controller is theirs from now.
    if (!viewer) this.sendPad(true);
  }

  /** A viewer asks the host for a seat (the engine holds it to one in a while); false when it
   *  couldn't go. */
  askSeat(): boolean {
    return !!this.watch && this.sendJson({ seat_ask: true });
  }

  /** The token this guest resumes with (tests). */
  get resumeToken(): string | null {
    return this.token;
  }

  private setStage(s: JoinStage): void {
    this.stage = s;
    this.syncInput();
    this.o.onStage(s);
  }

  start(): void {
    this.stopped = false;
    this.setStage({ kind: "connecting" });
    this.connect();
    // The first socket could not even be made (a bad address, or one the page may not open):
    // it has ended, and nothing is left running for it.
    if (this.stopped) return;
    this.pinger = setInterval(() => this.ping(), 1000);
    this.syncInput();
  }

  /** The controller is read and sent only while this guest plays (joined, with a seat): no
   *  animation-frame loop and no keepalive timer while connecting, asking, reconnecting or
   *  watching. A viewer's page spends nothing on a controller it does not have. */
  private syncInput(): void {
    const want = !this.stopped && this.stage.kind === "joined" && !this.watch;
    if (want === this.inputOn) return;
    this.inputOn = want;
    if (want) {
      const raf = this.o.raf ?? ((cb) => window.requestAnimationFrame(cb));
      const tick = () => {
        if (!this.inputOn) return;
        this.sendPad(false);
        this.raf = raf(tick);
      };
      this.raf = raf(tick);
      this.keepalive = setInterval(() => this.sendPad(false), KEEPALIVE_MS);
    } else {
      (this.o.cancelRaf ?? ((id) => window.cancelAnimationFrame(id)))(this.raf);
      if (this.keepalive) clearInterval(this.keepalive);
      this.keepalive = null;
    }
  }

  private connect(): void {
    let ws: WebSocket;
    try {
      ws = new this.WS(this.o.url);
    } catch {
      this.dropped();
      return;
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastHeard = this.now();
      const hello: Record<string, unknown> = { ...(this.o.helloExtra ?? {}), ...(this.o.helloMore?.() ?? {}), name: this.o.name };
      if (this.o.invite) hello.invite = this.o.invite;
      if (this.o.code) hello.code = this.o.code;
      if (this.token) hello.resume = this.token;
      if (this.o.role) hello.role = this.o.role;
      this.resumed = !!this.token;
      ws.send(JSON.stringify({ hello }));
    };
    ws.onmessage = (e: MessageEvent) => {
      if (this.ws !== ws) return;
      this.lastHeard = this.now();
      if (typeof e.data !== "string") {
        if (e.data instanceof ArrayBuffer && this.stage.kind === "joined") {
          // Voice (kind 7) beside the picture and sound.
          if (new Uint8Array(e.data, 0, Math.min(1, e.data.byteLength))[0] === 0x0b && this.o.onVoice) this.o.onVoice(e.data);
          else this.o.onFrame?.(e.data);
        }
        return;
      }
      this.onText(e.data);
    };
    ws.onclose = (e?: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      // An internet invite's transport says why it could not connect (join/rtcTransport).
      const why = netFailure(e);
      if (why === "mismatch") {
        // Not the host's engine: never with this link, resume or not.
        this.forgetToken();
        this.finish({ kind: "ended", why });
        return;
      }
      if (why && this.stage.kind !== "joined" && this.stage.kind !== "reconnecting") {
        this.finish({ kind: "ended", why });
        return;
      }
      this.dropped();
    };
    ws.onerror = () => {
      // onclose follows.
    };
  }

  private onText(text: string): void {
    if (this.o.onSelf && text.startsWith('{"self')) {
      try {
        const v = JSON.parse(text) as unknown;
        if (v && typeof v === "object" && ("self" in v || "self_remembered" in v || "self_start" in v)) {
          // Play is being started at home, or the person is asked something: no giving up yet.
          if ("self_start" in v) this.deadline = this.now() + SELF_WAIT_MS;
          this.o.onSelf(v as Record<string, unknown>);
          return;
        }
      } catch {
        // Not one: read as any other message.
      }
    }
    for (const m of readServerMessages(text)) this.onMessage(m);
  }

  private onMessage(m: ServerMessage): void {
    switch (m.kind) {
      case "pong": {
        const rtt = this.now() - m.t;
        if (rtt >= 0 && rtt < 60_000) this.o.onRtt?.(rtt);
        return;
      }
      case "asking":
        if (this.stage.kind !== "reconnecting") this.setStage({ kind: "asking" });
        return;
      case "waiting":
        // The engine holds this resume until the host plays again (a reload after they stopped
        // learns it here).
        if (!this.hostAway) {
          this.hostAway = true;
          this.deadline = this.now() + (this.o.helloMore && !this.token ? SELF_WAIT_MS : HOST_RESTART_WINDOW_MS);
        }
        this.attempt = 0;
        this.setStage(this.reconnectingStage());
        return;
      case "joined":
        if (this.o.role === "viewer" && !m.viewer && !this.resumed) {
          // Asked to watch, let in as a player: an engine from before viewers. Not what was
          // asked for: leave the seat at once, before anything is sent as a player.
          this.ws?.send(JSON.stringify({ leave: 1 }));
          this.forgetToken();
          this.finish({ kind: "refused", why: "no_viewers" });
          return;
        }
        this.setViewer(m.viewer ?? null);
        this.token = m.token;
        this.player = m.player;
        this.attempt = 0;
        this.hostAway = false;
        try {
          this.storage?.setItem(this.key, m.token);
        } catch {
          // Private mode: a reload asks again.
        }
        {
          const media = (m.track && (this.ws as { media?: TrackMedia | null } | null)?.media) || null;
          // The sound on the track too: the engine said so and the answer brought it.
          this.o.onCodec?.(m.hevc, media, !!media && m.audio && !!media.audio);
        }
        if (m.friend) this.o.onFriendPass?.(m.friend);
        this.setStage({ kind: "joined", player: m.player, hevc: m.hevc, ...(m.owner ? { owner: m.owner } : {}) });
        this.sendPad(true);
        return;
      case "refused":
        // A resume the engine no longer knows: the place is gone, not this invite's fault.
        this.forgetToken();
        // Waiting for the host, the place went with Play Together: they did not play again.
        // (Not when the host came back and needed their stream's controller: that says so.)
        if (this.hostAway && m.why !== "seat_taken" && !this.o.helloMore) this.finish({ kind: "ended", why: "host_stopped" });
        else
          this.finish({
            kind: "refused",
            why: m.why,
            ...(m.triesLeft != null ? { triesLeft: m.triesLeft } : {}),
            ...(m.waitS != null ? { waitS: m.waitS } : {}),
            ...(m.allowed != null ? { allowed: m.allowed } : {}),
            ...(m.suggest ? { suggest: m.suggest } : {}),
          });
        return;
      case "viewer":
        // (Whether their ask for a seat still shows is the status's to say.)
        if (this.watch) this.setViewer({ ...m.viewer, askedSeat: this.watch.askedSeat });
        return;
      case "role":
        this.moved(m.player, m.viewer);
        return;
      case "seat_ask":
        this.o.onSeatAsk?.({ ok: m.ok, why: m.why, retryS: m.retryS });
        return;
      case "room":
        this.o.onRoom?.(m.room);
        return;
      case "chat":
        this.o.onChat?.(m.line);
        return;
      case "chat_history":
        this.o.onChatHistory?.(m.lines);
        return;
      case "comms":
        this.o.onComms?.(m.comms);
        return;
      case "comms_refused":
        this.o.onCommsRefused?.(m.refused);
        return;
      case "voice":
        this.o.onVoiceState?.(m.voice);
        return;
      case "muted":
        this.o.onMuted?.(m);
        return;
      case "ready":
        this.o.onReady?.(m.leftS);
        return;
      case "bye":
        if (m.why === "host_stopped" && this.token) {
          // The place is kept while the host may start again: wait for them, coming back with
          // the token (the engine answers "waiting" until they do).
          this.hostWait();
          return;
        }
        this.forgetToken();
        this.finish({ kind: "ended", why: m.why });
        return;
      case "status":
        // Moved to another player while in (off the host's stream's controller onto a
        // controller of their own, #720): the place is the new one.
        if (this.stage.kind === "joined" && m.status.role) {
          // The role as the room has it (a move's own message may have been missed).
          if (m.status.viewer) this.moved(0, m.status.viewer);
          else if (m.status.player > 0) this.moved(m.status.player, null);
        } else if (this.stage.kind === "joined" && m.status.player > 0 && m.status.player !== this.stage.player) {
          this.player = m.status.player;
          this.setStage({ ...this.stage, player: m.status.player });
        }
        this.o.onStatus?.(m.status);
        return;
      case "feedback":
        if (m.rumble) this.o.onRumble?.(m.rumble[0], m.rumble[1]);
        if (m.light) this.o.onLight?.(m.light);
        return;
    }
  }

  /** The host stopped playing: drop this socket and come back with the token, for as long as the
   *  engine keeps the place. */
  private hostWait(): void {
    this.hostAway = true;
    this.deadline = this.now() + HOST_RESTART_WINDOW_MS;
    this.attempt = 0;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // Already closing.
    }
    this.scheduleRetry();
  }

  private reconnectingStage(): JoinStage {
    return {
      kind: "reconnecting",
      player: this.player,
      attempt: this.attempt,
      deadline: this.deadline,
      ...(this.hostAway ? { hostStopped: true } : {}),
    };
  }

  /** Out of time: the host did not play again, or the connection did not come back. */
  private giveUp(): void {
    this.forgetToken();
    this.finish({ kind: "ended", why: this.hostAway ? "host_stopped" : "gave_up" });
  }

  /** The socket is gone (or never came up): keep the place if there is one, else stop. */
  private dropped(): void {
    if (this.stopped) return;
    const s = this.stage;
    // (The host's own other device, waiting for Play to start at home, has no place yet: its code or
    // its proof brings it back.)
    if (s.kind === "joined" || (s.kind === "reconnecting" && (this.token || this.o.helloMore))) {
      if (s.kind === "joined") this.deadline = this.now() + RESUME_WINDOW_MS;
      this.scheduleRetry();
      return;
    }
    this.finish({ kind: "ended", why: "lost" });
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    if (this.now() >= this.deadline) {
      this.giveUp();
      return;
    }
    const wait = backoffMs(this.attempt);
    this.setStage(this.reconnectingStage());
    this.attempt += 1;
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.stopped) return;
      if (this.now() >= this.deadline) {
        this.giveUp();
        return;
      }
      this.connect();
    }, wait);
  }

  private forgetToken(): void {
    this.token = null;
    try {
      this.storage?.removeItem(this.key);
    } catch {
      // Nothing kept.
    }
  }

  private ping(): void {
    if (this.hostAway && !this.stopped && this.now() >= this.deadline + HOST_WAIT_SLACK_MS) {
      // Still waiting past the window (the engine's answer did not come): stop waiting.
      this.giveUp();
      return;
    }
    if (!this.stopped && this.stage.kind === "reconnecting" && this.now() >= this.deadline + HOST_WAIT_SLACK_MS) {
      // A socket came back but the engine never answered it: the place is gone by now.
      this.giveUp();
      return;
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WS.OPEN) return;
    if (this.stage.kind === "joined" && this.now() - this.lastHeard > SILENCE_MS) {
      // Wi-Fi gone quiet without a close: drop it and reconnect.
      this.ws = null;
      try {
        ws.close();
      } catch {
        // Already closing.
      }
      this.dropped();
      return;
    }
    ws.send(JSON.stringify({ ping: this.now() }));
    if (this.stage.kind === "joined" && this.o.readStats && ++this.pings % STATS_EVERY_PINGS === 0) {
      const stats = this.o.readStats();
      if (stats) ws.send(JSON.stringify({ stats }));
    }
  }
  private pings = 0;

  /** Let go of everything (the page is hidden or lost the focus), or take the pad back. */
  setNeutral(on: boolean): void {
    if (this.neutral === on) return;
    this.neutral = on;
    this.sendPad(true);
  }

  /** Send the pad when it changed, the keepalive is due, or `force`. */
  sendPad(force: boolean): void {
    const ws = this.ws;
    // A viewer has no controller: nothing is read, nothing is sent.
    if (this.watch || !ws || ws.readyState !== this.WS.OPEN || this.stage.kind !== "joined") return;
    const now = this.now();
    let p: PadState;
    let again = false;
    if (this.neutral) {
      this.psLatch.reset();
      p = { ...IDLE_PAD, touch: null, motion: null };
    } else {
      // A quick tap of PS (the TV's "Who's using this controller?" wants one) is kept down a
      // moment, so it is sent and the console sees it (lib/psButton.ts). The animation-frame loop
      // and the keepalive send the release.
      const read = this.o.readPad();
      const kept = this.psLatch.apply(read.buttons, now);
      p = kept.buttons === read.buttons ? read : { ...read, buttons: kept.buttons };
      // PS pressed again while the last tap was held out: this frame lets go, the next (now,
      // while it is still down) presses again.
      again = kept.again === 0;
    }
    if (!force && samePad(p, this.last) && now - this.lastSent < KEEPALIVE_MS) return;
    this.last = p;
    this.lastSent = now;
    this.seq = (this.seq + 1) >>> 0;
    ws.send(encodePadFrame(this.seq, p));
    if (again) this.sendPad(false);
  }

  private clearTimers(): void {
    this.inputOn = false;
    (this.o.cancelRaf ?? ((id) => window.cancelAnimationFrame(id)))(this.raf);
    if (this.keepalive) clearInterval(this.keepalive);
    if (this.pinger) clearInterval(this.pinger);
    if (this.retry) clearTimeout(this.retry);
    this.keepalive = this.pinger = this.retry = null;
  }

  private finish(s: JoinStage): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // Already closed.
    }
    this.setStage(s);
  }

  /** The picture waits for a keyframe (#648): ask the host's engine to get one from the PS5.
   *  The player spaces these out; the engine does too. */
  /** A text message to the host's engine while joined (chat, mic state, ready); false when it
   *  couldn't go. */
  /** The host's own other device before it is in (Play is being started): `self_again`,
   *  `self_passcode`. */
  sendWaiting(m: Record<string, unknown>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WS.OPEN || this.stage.kind !== "reconnecting") return false;
    ws.send(JSON.stringify(m));
    return true;
  }

  sendJson(m: Record<string, unknown>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WS.OPEN || this.stage.kind !== "joined") return false;
    // A viewer: nothing that is a player's to send, and the mic only when the host lets them talk.
    if (this.watch && ("ready" in m || "release" in m || "keyframe" in m || ("mic" in m && !this.watch.talk))) return false;
    ws.send(JSON.stringify(m));
    return true;
  }

  /** A binary message while joined (voice, kind 6). Pads always go first: voice is only sent when
   *  the socket has little waiting. */
  sendBinary(b: Uint8Array<ArrayBuffer>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WS.OPEN || this.stage.kind !== "joined") return false;
    if (this.watch && !this.watch.talk) return false;
    if ((ws.bufferedAmount ?? 0) > 16 * 1024) return false;
    ws.send(b);
    return true;
  }

  askKeyframe(): void {
    const ws = this.ws;
    // A viewer waits for the next keyframe (the engine asks one for all who wait).
    if (!this.watch && ws && ws.readyState === this.WS.OPEN && this.stage.kind === "joined") {
      ws.send(JSON.stringify({ keyframe: true }));
    }
  }

  /** Leave: let go of the pad, say so, and forget the place. */
  leave(): void {
    const ws = this.ws;
    if (ws && ws.readyState === this.WS.OPEN) {
      if (this.stage.kind === "joined" && !this.watch) {
        this.seq = (this.seq + 1) >>> 0;
        ws.send(encodePadFrame(this.seq, IDLE_PAD));
      }
      ws.send(JSON.stringify({ leave: 1 }));
    }
    this.forgetToken();
    this.finish({ kind: "ended", why: "left" });
  }

  /** Stop without leaving (the page is going away): the place stays for a reload. */
  stop(): void {
    const ws = this.ws;
    if (ws && ws.readyState === this.WS.OPEN && this.stage.kind === "joined" && !this.watch) {
      this.seq = (this.seq + 1) >>> 0;
      ws.send(encodePadFrame(this.seq, IDLE_PAD));
    }
    this.stopped = true;
    this.clearTimers();
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // Already closed.
    }
  }
}
