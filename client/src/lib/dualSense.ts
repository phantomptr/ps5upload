// A DualSense's own features in Remote Play: adaptive triggers and haptics (motion and the
// touchpad come with the pad's input reports, lib/padTouchpad.ts).
//
// When the desktop app finds a DualSense at the start of a stream (and Settings › DualSense
// effects is on), the session is started in DualSense mode: the console is told the pad is one
// and sends trigger effects and haptics instead of plain rumble (engine rp_stream). The page
// passes them on to the app, which writes the triggers to the pad over HID
// (commands/pad_dualsense.rs) and plays the haptics on its USB audio device
// (commands/pad_haptics.rs). Where the haptics cannot be played there (Bluetooth, or a Mac
// whose DualSense audio is still set to stereo), they are turned into rumble
// instead, so the pad still vibrates. Games may still send plain rumble in this mode (#1009): the
// app writes it to the pad over HID too (`rumble`), since the page's own vibration cannot reach a
// pad the app holds open. A stream started without DualSense mode does the same (`PadRumble`),
// so a DualSense found only after the start still vibrates; its triggers and haptics need a new
// start. The console's light-bar colour goes to the pad over HID in every desktop stream
// (`PadLight`, #1013). Browsers never start DualSense mode. The Android app does only with a
// DualSense on a USB cable and its own setting on (lib/padUsb.ts, #1435); haptics are rumble there,
// except on a PlayStation Portal's own controller with the switch for fine vibration on.

import { invoke as rawInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { invoke } from "./invokeLogged";
import { isAndroid, isMobile } from "./platform";
import { isTauriEnv, safeUnlisten } from "./tauriEnv";

export interface DualSenseInfo {
  connected: boolean;
  usb: boolean;
  /** Its USB audio device is there, for the haptics. */
  haptics: boolean;
  /** This computer doesn't let the app open it (Linux with no udev rule for it). */
  blocked?: boolean;
}

/** Only the desktop app reads a DualSense natively. */
export function dualSenseCapable(): boolean {
  return isTauriEnv() && !isMobile();
}

/** An app with a DualSense reader of its own: the desktop's, or the Android app's for one on a USB
 *  cable (lib/padUsb.ts), which runs only when Settings lets it. */
function readerHere(): boolean {
  return isTauriEnv() && (!isMobile() || isAndroid());
}

/** Why a look for a DualSense found none it can use, for the log. */
export type DualSenseMiss = "none attached" | "this computer does not let the app open it" | "the look failed";

/** One look, with the reason when there is none to use. */
export async function lookForDualSense(): Promise<{ info: DualSenseInfo | null; why: DualSenseMiss | null }> {
  try {
    const info = await invoke<DualSenseInfo>("pad_dualsense_info");
    if (!info?.connected) return { info: null, why: "none attached" };
    if (info.blocked) return { info: null, why: "this computer does not let the app open it" };
    return { info, why: null };
  } catch {
    return { info: null, why: "the look failed" };
  }
}

/** A controller the page already sees is a DualSense (by name, or Sony's ids for it and the
 *  Edge), so one the app's own look missed is worth another look. */
export function dualSenseHinted(pads: ReadonlyArray<Gamepad | null>): boolean {
  return pads.some((g) => !!g?.connected && /dualsense|054c.*(0ce6|0df2)/i.test(g.id));
}

/** The longest a start waits for a DualSense the page sees and the app's look did not find. */
export const DUALSENSE_START_WAIT_MS = 2000;
const DUALSENSE_LOOK_EVERY_MS = 250;

/**
 * The DualSense a stream starts with (#1009, #1013). One look is the rule: a start with no
 * DualSense is not held up. Only when the page itself sees a DualSense (`hinted`) and the look
 * found none (it was just plugged in or just woke, and is not listed yet) is it looked for again,
 * for at most [`DUALSENSE_START_WAIT_MS`]: without that the whole session ran without triggers
 * and haptics. `line` is what the log gets.
 */
export async function findDualSenseAtStart(
  hinted: () => boolean,
  opts: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<{ info: DualSenseInfo | null; line: string }> {
  if (!dualSenseCapable()) return { info: null, line: "controller effects: not the desktop app" };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  const t0 = now();
  let looks = 1;
  let got = await lookForDualSense();
  while (!got.info && got.why === "none attached" && hinted() && now() - t0 < DUALSENSE_START_WAIT_MS) {
    await sleep(DUALSENSE_LOOK_EVERY_MS);
    looks++;
    got = await lookForDualSense();
  }
  const waited = looks > 1 ? ` after ${looks} looks in ${Math.round(now() - t0)} ms` : "";
  if (!got.info) {
    return { info: null, line: `controller effects: no DualSense mode, ${got.why}${waited}` };
  }
  const how = got.info.usb ? (got.info.haptics ? "USB, haptics on its audio device" : "USB, haptics as rumble (no audio device)") : "Bluetooth, haptics as rumble";
  return { info: got.info, line: `controller effects: DualSense mode (${how})${waited}` };
}

/** Call `seen` when the app's reader opens a DualSense (each time it does); returns the stop. */
export async function onDualSenseSeen(seen: () => void): Promise<() => void> {
  if (!readerHere()) return () => {};
  try {
    const un = await listen("pad-dualsense-seen", () => seen());
    return () => safeUnlisten(un);
  } catch {
    return () => {};
  }
}

/** What the app's readers did for the stream (commands/pad_dualsense.rs `PadStats`). */
export interface NativePadStats {
  pad_opens: number;
  pad_lost: number;
  triggers_set: number;
  triggers_written: number;
  trigger_write_errors: number;
  triggers_rewritten: number;
  haptics_played: number;
  haptics_not_played: number;
  /** Rumble levels taken for the pad, refused (no pad took output reports), and output reports
   *  written with a level, and such writes that failed (#1009). */
  rumble_set: number;
  rumble_refused: number;
  rumble_written: number;
  rumble_write_errors: number;
  /** Light-bar colours handed to the app, output reports written with light-bar bytes, and such
   *  writes that failed (#1013). */
  light_set: number;
  light_written: number;
  light_write_errors: number;
}

/** The readers' counts for the stream now playing or just ended; null where the app has none. */
export async function nativePadStats(): Promise<NativePadStats | null> {
  if (!readerHere()) return null;
  try {
    return (await rawInvoke<NativePadStats>("pad_dualsense_stats")) ?? null;
  } catch {
    return null;
  }
}

/** A DualSense is attached and this computer doesn't let the app open it. */
export async function dualSenseBlocked(): Promise<boolean> {
  if (!dualSenseCapable()) return false;
  try {
    const info = await invoke<DualSenseInfo>("pad_dualsense_info");
    return !!info?.connected && !!info.blocked;
  } catch {
    return false;
  }
}

/** What the stream hands over in DualSense mode (lib/remotePlayStream.ts). */
export interface DualSenseSink {
  /** Each trigger's effect: [mode, 10 parameters]. */
  triggers(left: number[], right: number[]): void;
  /** The console's effect strengths: 0 off, 1 strong, 2 medium, 3 weak. */
  intensity(haptics: number, triggers: number): void;
  /** One 10 ms haptics frame: 3 kHz stereo s16le. */
  haptics(pcm: Uint8Array): void;
  /** The console's rumble, written to the DualSense by the app (#1009): the strong and weak motor
   *  levels, 0-255 (both 0 stops them). True: a pad takes it; false: play it another way. */
  rumble?(strong: number, weak: number): Promise<boolean>;
}

/** Haptics this quiet are not rumble. */
const RUMBLE_MIN = 100;
/** Haptics frames averaged into one rumble level. */
const FRAMES_PER_RUMBLE = 3;

/** Haptics as rumble, for a pad that cannot play them (normal strength): each frame's mean loudness, the louder side, then
 *  averaged over three frames. `push` returns a rumble level (0-255) every third frame,
 *  otherwise null; a zero is returned once after rumbling, to stop it. */
export class HapticsRumble {
  private sum = 0;
  private n = 0;
  private on = false;

  push(pcm: Uint8Array): number | null {
    const v = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const count = Math.floor(pcm.byteLength / 4);
    if (count) {
      let l = 0;
      let r = 0;
      for (let i = 0; i < count; i++) {
        l += Math.abs(v.getInt16(i * 4, true)) * 2;
        r += Math.abs(v.getInt16(i * 4 + 2, true)) * 2;
      }
      l = Math.floor(l / count);
      r = Math.floor(r / count);
      let strength = Math.max(l > RUMBLE_MIN ? l : 0, r > RUMBLE_MIN ? r : 0);
      // A floor for pads that drop the low bits.
      if (strength > 0 && strength < 512) strength = 512;
      this.sum += Math.min(strength, 0xffff);
    }
    this.n++;
    if (this.n < FRAMES_PER_RUMBLE) return null;
    const level = Math.floor(this.sum / FRAMES_PER_RUMBLE) >> 8;
    this.sum = 0;
    this.n = 0;
    if (level === 0 && !this.on) return null;
    this.on = level > 0;
    return level;
  }

  /** No frame has come for a while, or none counts any more: starts afresh. True when a level was
   *  on, which has to be stopped now. */
  end(): boolean {
    const was = this.on;
    this.sum = 0;
    this.n = 0;
    this.on = false;
    return was;
  }
}

/** The console sends haptics only while there are some: a silence this long is their end (#1435).
 *  Frames come every 10 ms, so this is well past a late one. */
export const HAPTICS_SILENCE_MS = 150;

/** How often a held rumble level is renewed: well inside the app's 5 s hold. */
const RUMBLE_RENEW_MS = 1000;

/**
 * The console's rumble, written to a DualSense by the app over HID (#1009). A DualSense-mode
 * stream has one inside its [`DualSenseEffects`]; every other stream in the desktop app has one
 * of its own, so a DualSense the app's reader opens after the start (plugged in, switched on or
 * woken late) still vibrates without a new start: the browser's own vibration cannot reach a pad
 * the app holds open, and the Windows web view never vibrates one. With no DualSense open the
 * app answers false and the page plays the level another way; the next level goes to a pad that
 * has shown up since. Nothing is latched for the session.
 */
export class PadRumble {
  private timer: ReturnType<typeof setInterval> | undefined;

  /** True: a DualSense open in the app took the level; false: play it another way. */
  async rumble(strong: number, weak: number): Promise<boolean> {
    // Not logged: many a second.
    const level = (v: number) => Math.max(0, Math.min(255, Math.round(v) || 0));
    const [s, w] = [level(strong), level(weak)];
    this.keep(s, w);
    return this.send(s, w);
  }

  private async send(strong: number, weak: number): Promise<boolean> {
    try {
      return (await rawInvoke<boolean>("pad_dualsense_rumble", { strong, weak })) === true;
    } catch {
      return false;
    }
  }

  /** A game can hold one rumble level for many seconds without sending it again, while the app
   *  stops a level nothing renewed for RUMBLE_HOLD (5 s) so a page that died mid-rumble cannot
   *  leave the motors running. While a level is on, the live page renews it every second. */
  private keep(strong: number, weak: number): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    if (strong === 0 && weak === 0) return;
    this.timer = setInterval(() => void this.send(strong, weak), RUMBLE_RENEW_MS);
  }

  /** The stream ended: no more renewals, and the app lets the pad go (motors stopped, triggers
   *  free, its own light back). */
  stop(): void {
    this.keep(0, 0);
    void invoke("pad_dualsense_reset").catch(() => {});
  }
}

/** A colour the app already has is handed over again this often, so one it lost (its reader
 *  stopped and started again mid-stream) comes back; the app writes only a change to the pad. */
const LIGHT_REPEAT_MS = 1000;

/**
 * The console's light-bar colour, written to a DualSense by the app over HID (#1013), in every
 * desktop stream: DualSense mode or not, so a pad opened after the start lights up too. The
 * console sends the colour many times a second, mostly the same one; only a change (and the same
 * colour once a second) is handed to the app, which coalesces the writes and gives the pad its
 * own light back when the stream ends (`pad_dualsense_reset`, sent by [`PadRumble.stop`]).
 * Browsers have no way to set a controller's light (the Gamepad API has none), so elsewhere
 * nothing is written.
 *
 * #1009: black before any colour is "no colour set", not "light off": a console that never sets
 * one sends 0,0,0 the whole stream, and writing that put the light bar out. The pad keeps its own
 * light until the console names a colour; black after one is written (a game turning it off).
 */
export class PadLight {
  private last = "";
  private at = 0;
  private playerIndex: number | null = null;

  constructor(private now: () => number = () => Date.now()) {}

  /** True: the colour was handed to the app (it changed, or a repeat was due). */
  light(rgb: readonly number[]): boolean {
    const [r, g, b] = [0, 1, 2].map((i) => Math.max(0, Math.min(255, Math.round(Number(rgb[i])) || 0)));
    const key = `${r},${g},${b}`;
    if (key === "0,0,0" && this.last === "") return false;
    const t = this.now();
    if (key === this.last && t - this.at < LIGHT_REPEAT_MS) return false;
    this.last = key;
    this.at = t;
    // Not logged: many a second.
    void rawInvoke("pad_dualsense_light", { r, g, b }).catch(() => {});
    // The player number rides along, so an app reader that started again has it back too.
    if (this.playerIndex !== null) this.sendPlayer(this.playerIndex);
    return true;
  }

  /** The console's player number for this pad (from 0; the engine sends it when it changes): a
   *  DualSense shows it on its player lights. */
  player(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index > 255) return;
    this.playerIndex = index;
    this.sendPlayer(index);
  }

  private sendPlayer(index: number): void {
    void rawInvoke("pad_dualsense_player", { index }).catch(() => {});
  }
}

/** What may be done with haptics frames just now: played on the pad where that works ("fine"), made
 *  rumble of ("plain", for the rest of the stream), or nothing ("none"). */
export type HapticsChoice = "fine" | "plain" | "none";

/** The app side of one DualSense-mode stream. `vibrate` plays a rumble level on the pads (the
 *  stream's own rumble path, which honours Settings › Controller vibration). */
export class DualSenseEffects implements DualSenseSink {
  private native: boolean;
  private pad = new PadRumble();
  private fallback = new HapticsRumble();
  private hapticsOff = false;
  private silence: ReturnType<typeof setTimeout> | undefined;

  constructor(
    info: DualSenseInfo,
    private vibrate: (strong: number, weak: number) => void,
    private choice: () => HapticsChoice = () => "fine",
  ) {
    this.native = info.usb && info.haptics;
    if (this.native) void invoke("pad_haptics_set", { on: true }).catch(() => (this.native = false));
  }

  triggers(left: number[], right: number[]): void {
    void invoke("pad_dualsense_triggers", { left, right }).catch(() => {});
  }

  intensity(haptics: number, triggers: number): void {
    this.hapticsOff = haptics === 0;
    if (this.hapticsOff) this.hapticsEnd();
    void invoke("pad_dualsense_intensity", { haptics, triggers }).catch(() => {});
  }

  haptics(pcm: Uint8Array): void {
    if (this.native) {
      const choice = this.choice();
      if (choice === "none") return;
      if (choice === "plain") {
        // Closed before the first level is written: the two are never felt together.
        this.native = false;
        void invoke("pad_haptics_set", { on: false }).catch(() => {});
      }
    }
    if (this.native) {
      // Not logged: a hundred a second. False: no stream opened on the pad, so rumble instead.
      void rawInvoke<boolean>("pad_haptics_push", { pcm: Array.from(pcm) })
        .then((played) => {
          if (!played) this.native = false;
        })
        .catch(() => (this.native = false));
      return;
    }
    if (this.hapticsOff) return;
    const level = this.fallback.push(pcm);
    if (level !== null) this.vibrate(level, level);
    // A level holds until the next one, and after the last frame none comes.
    clearTimeout(this.silence);
    this.silence = setTimeout(() => this.hapticsEnd(), HAPTICS_SILENCE_MS);
  }

  private hapticsEnd(): void {
    clearTimeout(this.silence);
    if (this.fallback.end()) this.vibrate(0, 0);
  }

  rumble(strong: number, weak: number): Promise<boolean> {
    return this.pad.rumble(strong, weak);
  }

  /** The stream ended: rumble and triggers off, the pad's audio closed. */
  stop(): void {
    clearTimeout(this.silence);
    this.pad.stop();
    void invoke("pad_haptics_set", { on: false }).catch(() => {});
  }
}
