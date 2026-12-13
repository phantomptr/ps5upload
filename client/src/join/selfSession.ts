// "Play from another device", the device's side of one way in (engine join_self.rs and
// join_self_start.rs), from the first hello to the game: what it says (a code's one-time key, or a
// remembered device's proof), what the engine answers (who it reached, the PS5 being woken, the
// passcode it asks for, why a start failed), and "Remember". Shared by the website's pages
// (join/PlayPages.tsx) and the app's "Play from here" (state/joinSession.ts); only how the
// connection is made differs (`SelfWay.transport`).

import { tokenKey } from "../lib/joinClient";
import type { InternetInvite } from "../lib/joinProtocol";
import { hubSocketUrl, type JoinTransport } from "./rtcTransport";
import { JoinSession } from "./session";
import {
  deviceProof,
  hostProof,
  loadSelfDevice,
  newDeviceSecret,
  saveSelfDevice,
  selfDeviceName,
  type SelfConsole,
  type SelfDevice,
  type SelfTicket,
  lastConsole,
} from "./selfCode";

/** A code's connection kept for this tab while it plays (Full screen's trip in a Tesla reloads
 *  the page): no secret, the place is the resume token's. */
export interface Trip {
  room: string;
  hub: string;
  fp: string;
  host: string;
}

/** How it goes in: a code's ticket, this device remembered (playing the PS5 `console` names, else
 *  the last one), or back after a reload (the same code's connection, its place kept by the
 *  resume token). */
export type SelfTarget =
  | { kind: "code"; ticket: SelfTicket; hub: string }
  | { kind: "device"; dev: SelfDevice; console?: string | null }
  | { kind: "trip"; trip: Trip };

/** A step of Play being started at home. */
export interface SelfStart {
  stage: "waking" | "starting" | "passcode" | "failed";
  /** The PS5's name in the host's app. */
  console: string;
  /** "passcode": the last one was wrong. */
  retry: boolean;
  /** "failed": why, in a word (join_self_start.rs `why_word`, `slow`, `timeout`). */
  why: string | null;
  waitS: number | null;
  /** "failed": the PS5 ("other_console") or the device ("device_playing") in the way, by name. */
  other: string | null;
}

const str = (x: unknown): string | null => (typeof x === "string" && x ? x : null);

export function readSelfStart(v: unknown): SelfStart | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const stage = o.stage;
  if (stage !== "waking" && stage !== "starting" && stage !== "passcode" && stage !== "failed") return null;
  return {
    stage,
    console: str(o.console)?.slice(0, 64) ?? "PS5",
    retry: o.retry === true,
    why: str(o.why),
    waitS: typeof o.wait_s === "number" && o.wait_s > 0 ? Math.round(o.wait_s) : null,
    other: str(o.other)?.slice(0, 64) ?? null,
  };
}

/** The PS5s the engine names to a remembered device: ids of its own and names, never an address. */
export function readSelfConsoles(v: unknown): SelfConsole[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .flatMap((c) => {
      const id = str(c.id);
      return id && /^[A-Za-z0-9_-]{8,32}$/.test(id) ? [{ id, name: (str(c.name) ?? "PS5").slice(0, 64), now: c.now === true }] : [];
    })
    .slice(0, 16);
}

export function targetHost(t: SelfTarget): string {
  return t.kind === "code" ? t.ticket.host : t.kind === "device" ? t.dev.host : t.trip.host;
}

/** The PS5 a way in is for, by name, before the engine said which: the one chosen, else the last
 *  one played. */
export function targetConsole(t: SelfTarget): string | null {
  if (t.kind !== "device") return null;
  return (t.dev.consoles?.find((c) => c.id === t.console) ?? lastConsole(t.dev))?.name ?? null;
}

/** The engine's hub room for a way in, checked against its certificate when the way names one (a
 *  remembered device takes the certificate the answer has, and proves itself for exactly that
 *  one: the engine's answer proves it back). */
export function targetInvite(t: SelfTarget): InternetInvite {
  const at = t.kind === "code" ? { room: t.ticket.room, fp: t.ticket.fp, hub: t.hub } : t.kind === "device" ? { room: t.dev.room, fp: "", hub: t.dev.hub } : t.trip;
  return { room: at.room, key: "", fp: at.fp, hub: at.hub };
}

export interface SelfSnap {
  /** The last step of Play being started, until the game is on. */
  start: SelfStart | null;
  /** The passcode was sent and the PS5 has not answered yet. */
  checking: boolean;
  joinedOnce: boolean;
  remember: "ask" | "saving" | "done" | "no";
  /** The answer did not prove to be the engine that remembers this device: nothing goes on. */
  notVerified: boolean;
  /** The PS5 this plays, by name, when the engine said it. */
  console: string | null;
}

export interface SelfPlayOptions {
  target: SelfTarget;
  /** How the connection is made: `onAnswerFp` must be told the certificate of each answer before
   *  the session's hello goes. */
  transport: (inv: InternetInvite, onAnswerFp: (fp: string) => Promise<void>) => JoinTransport;
  /** The keyboard is the game's only while this says so (the app). */
  keysLive?: () => boolean;
  /** Where a remembered device is kept (tests). */
  save?: (d: SelfDevice) => boolean;
  log?: (m: string) => void;
}

export class SelfPlay {
  readonly session: JoinSession;
  readonly target: SelfTarget;
  private snap: SelfSnap;
  private listeners = new Set<() => void>();
  private info: { room: string | null; hub: string | null; host: string | null } = { room: null, hub: null, host: null };
  private secret: string | null = null;
  private off: (() => void) | null = null;
  private fp = "";
  private proof = "";
  /** A remembered device: the engine proved it is the one that remembers it. Until then no step of
   *  its start is shown and no passcode goes out (a code's blob and a trip name the certificate). */
  private verified = false;
  private early: SelfStart | null = null;
  /** This device's own word for a code it came with: the same device may try it again while it
   *  isn't in yet (engine join_self.rs `Code::claim`). */
  private readonly word: string;

  constructor(private readonly o: SelfPlayOptions) {
    const t = o.target;
    this.target = t;
    this.verified = t.kind !== "device";
    this.word = t.kind === "code" ? newDeviceSecret().slice(0, 22) : "";
    this.snap = {
      start: null,
      checking: false,
      joinedOnce: false,
      remember: t.kind === "code" ? "ask" : "no",
      notVerified: false,
      console: null,
    };
    // A code or a remembered device takes a fresh place; only a trip back resumes the one it had.
    if (t.kind !== "trip") this.forgetPlace();
    const inv = targetInvite(t);
    const transport = o.transport(inv, async (fp) => {
      // Another certificate proves itself anew.
      if (fp !== this.fp) {
        this.verified = t.kind !== "device";
        this.early = null;
      }
      this.fp = fp;
      if (t.kind === "device") this.proof = await deviceProof(t.dev.secret, fp).catch(() => "");
    });
    this.session = new JoinSession({
      url: hubSocketUrl(inv.hub),
      invite: null,
      name: selfDeviceName(),
      host: targetHost(t) || null,
      transport,
      owner: true,
      internet: true,
      ...(o.keysLive ? { keysLive: o.keysLive } : {}),
      selfPlay: {
        hello: () =>
          t.kind === "code"
            ? { self: { v: 2, k: t.ticket.key, c: this.word } }
            : t.kind === "device"
              ? { self: { v: 2, d: t.dev.device, p: this.proof, ...(t.console ? { c: t.console } : {}) } }
              : {},
        onMessage: (m) => this.onMessage(m),
      },
    });
  }

  get snapshot(): SelfSnap {
    return this.snap;
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private set(p: Partial<SelfSnap>): void {
    this.snap = { ...this.snap, ...p };
    for (const l of this.listeners) l();
  }

  start(): void {
    this.off ??= this.session.subscribe(() => {
      if (this.session.snapshot.stage.kind === "joined" && (!this.snap.joinedOnce || this.snap.start)) this.set({ joinedOnce: true, start: null, checking: false });
    });
    this.session.start();
  }

  /** The page goes or the way in is given up: the place is kept for a reload (a trip). */
  stop(): void {
    this.off?.();
    this.off = null;
    this.session.stop();
  }

  private forgetPlace(): void {
    try {
      sessionStorage.removeItem(tokenKey(null));
    } catch {
      // Nothing kept.
    }
  }

  private onMessage(m: Record<string, unknown>): void {
    const t = this.target;
    const started = readSelfStart(m.self_start);
    if (started) {
      if (!this.verified) {
        this.early = started;
        return;
      }
      this.set({ start: started, checking: false, console: started.console });
      return;
    }
    if (m.self && typeof m.self === "object") {
      const s = m.self as Record<string, unknown>;
      this.info = { room: str(s.room), hub: str(s.hub), host: str(s.host) };
      this.set({ console: str(s.console)?.slice(0, 64) ?? null });
      if (t.kind === "device") {
        // The engine proves it is the one that remembers this device, for the certificate this
        // connection has: nothing goes on unless it does.
        const proof = str(s.proof);
        const consoles = readSelfConsoles(s.consoles);
        const fp = this.fp;
        void hostProof(t.dev.secret, fp).then((want) => {
          if (fp !== this.fp) return;
          if (!proof || proof !== want) {
            this.session.stop();
            this.set({ notVerified: true });
            return;
          }
          this.verified = true;
          const early = this.early;
          this.early = null;
          if (early) this.set({ start: early, checking: false, console: early.console });
          // What it may play and the host's name may have changed at home.
          if (consoles.length) this.save({ ...t.dev, host: this.info.host ?? t.dev.host, consoles });
        });
      }
      return;
    }
    if (m.self_remembered && typeof m.self_remembered === "object") {
      const r = m.self_remembered as Record<string, unknown>;
      const id = str(r.device);
      const consoles = readSelfConsoles(r.consoles);
      if (id && this.secret && t.kind === "code") {
        this.save({
          room: this.info.room ?? t.ticket.room,
          hub: this.info.hub ?? t.hub,
          device: id,
          secret: this.secret,
          host: this.info.host ?? t.ticket.host,
          saved: Math.floor(Date.now() / 1000),
          ...(consoles.length ? { consoles } : {}),
        });
        this.set({ remember: "done" });
      }
    }
  }

  private save(d: SelfDevice): void {
    // Forgotten on this device meanwhile: it stays forgotten.
    if (this.target.kind === "device" && !this.o.save && loadSelfDevice()?.device !== d.device) return;
    (this.o.save ?? saveSelfDevice)(d);
  }

  /** "Remember this device": a secret of its own, kept here; the engine keeps only its hash. */
  remember(yes: boolean): void {
    if (!yes) return this.set({ remember: "no" });
    this.secret = newDeviceSecret();
    this.set({ remember: "saving" });
    this.session.client.sendJson({ self_remember: { secret: this.secret, name: selfDeviceName() } });
  }

  /** Starting Play failed: again, on the same connection. */
  again(): void {
    if (this.session.client.sendWaiting({ self_again: 1 })) this.set({ start: this.snap.start && { ...this.snap.start, stage: "starting", why: null } });
  }

  /** Another device plays now: play here instead. */
  take(): void {
    if (this.session.client.sendWaiting({ self_take: 1 })) this.set({ start: null });
  }

  /** The PS5 user's sign-in passcode, typed here (null: not now). Goes to the host's engine on
   *  this connection only; never kept. */
  passcode(digits: string | null): void {
    if (!this.verified || (digits !== null && !/^\d{4}$/.test(digits))) return;
    if (this.session.client.sendWaiting({ self_passcode: digits })) this.set({ checking: true });
  }
}
