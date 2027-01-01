/**
 * The picture tools and screenshots for a picture the Android device decodes itself (#1435,
 * lib/androidVideo.ts). The page never has its pixels, so the app does the work: with a tool on, its
 * decoder draws into a texture and the page's own shaders (pictureShaders.ts, built into the app)
 * bring it onto the surface (NativeVideoGl.kt). With every tool off it decodes straight onto the surface,
 * the shortest way there is, and nothing here runs.
 *
 * Upscaling is not offered here: what asks for it gets its sharpening at the picture's own size, as
 * on any screen no larger than the picture.
 */

import { androidVideoBridge, type AndroidVideoBridge } from "./androidVideo";
import { debands, rcasStops, sharpens, type Enhance, type PictureTools } from "./rpPicture";

/** What the app draws: the numbers the shaders take. */
export interface DevicePlan {
  /** Brightness, contrast and saturation, as the colour pass takes them. */
  tone: [number, number, number];
  deband: boolean;
  /** RCAS's `sharp`; null: no sharpening. */
  sharp: number | null;
  crop: boolean;
  /** Scaled with hard edges. */
  nearest: boolean;
  /** Left of this part of the width (0-1) the picture stays as it came. */
  compare: number | null;
}

/** No tool at all, for the moment until the decoder draws by itself again. */
export const AS_IT_CAME: DevicePlan = { tone: [0, 1, 1], deband: false, sharp: null, crop: false, nearest: false, compare: null };

/** What to draw for these tools, or null when the decoder can draw by itself. */
export function devicePlan(p: PictureTools, compare: number | null = null): DevicePlan | null {
  const sharp = sharpens(p) && deviceEnhance(p) !== "off";
  const toned = p.brightness !== 0 || p.contrast !== 0 || p.saturation !== 0;
  if (!sharp && !toned && !debands(p) && !p.crop219 && !p.pixelated && compare === null) return null;
  return {
    tone: [p.brightness / 100, 1 + p.contrast / 100, 1 + p.saturation / 50],
    deband: debands(p),
    sharp: sharp ? Math.pow(2, -rcasStops(p.sharpen)) : null,
    crop: p.crop219,
    nearest: p.pixelated,
    compare,
  };
}

/** What a choice of sharpening and upscaling comes to here (Smart does nothing but enlarge, unless
 *  sharpening was asked for with it). */
export function deviceEnhance(p: PictureTools): Extract<Enhance, "off" | "sharpen"> {
  return p.enhance === "off" || (p.enhance === "smart" && p.sharpen === 0) ? "off" : "sharpen";
}

/** Whether this app can draw with the tools. */
export function deviceHasTools(bridge: AndroidVideoBridge | null = androidVideoBridge()): boolean {
  return typeof bridge?.tools === "function";
}

/** Whether this app takes screenshots of the device's picture. */
export function deviceHasShots(bridge: AndroidVideoBridge | null = androidVideoBridge()): boolean {
  return typeof bridge?.shoot === "function" && typeof bridge.shotTaken === "function";
}

/** Tell the app what to draw with: at once while it draws with tools, else from its next start. */
export function sendPlan(plan: DevicePlan | null, bridge: AndroidVideoBridge | null = androidVideoBridge()): void {
  try {
    bridge?.tools?.(plan ? JSON.stringify(plan) : "");
  } catch {
    // Gone with its activity.
  }
}

/** The longest a screenshot is waited for (writing the PNG takes most of it). */
const SHOT_MS = 6000;

/** The picture as it is on the screen, at its own size, as a PNG; null when there is none. */
export async function deviceShot(bridge: AndroidVideoBridge | null = androidVideoBridge()): Promise<Blob | null> {
  if (!bridge?.shoot || !bridge.shotTaken) return null;
  bridge.shoot();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (const end = Date.now() + SHOT_MS; Date.now() < end; ) {
    // Between two pieces the page does what else it has to: a picture, the sticks.
    await new Promise((r) => setTimeout(r, parts.length ? 0 : 50));
    const got = bridge.shotTaken();
    if (!got) continue;
    if (got === "-") return null;
    if (got === ".") return new Blob(parts, { type: "image/png" });
    parts.push(fromBase64(got));
  }
  return null;
}

/** A plain loop: `Uint8Array.from` with a function takes ten times as long. */
function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

/** What a bug report says about the device's picture: from a device nobody here has, this is how we
 *  learn whether the tools work and what they cost. */
export interface DeviceVideoFacts {
  /** How the picture gets onto the screen now. */
  path: "direct" | "shaders";
  /** Times it went from one to the other. */
  switches: number;
  /** With the tools: pictures drawn, pictures skipped because a newer one was there already. */
  drawn: number;
  skipped: number;
  /** With the tools: ms from the decoder's picture until the graphics chip was done with it (one
   *  picture in ten is timed). */
  ms: { timed: number; median: number | null; longest: number | null; budget: number };
  /** Why the tools were turned off, if they were. */
  off: string | null;
  shots: { taken: number; failed: number };
}

/** Timed pictures in a row over the limit before the tools go: about two seconds at 60 a second. */
const SLOW_IN_A_ROW = 12;
const KEPT = 120;
const FRESH_MS = 3000;

const middle = (of: number[]): number | null => (of.length ? [...of].sort((a, b) => a - b)[of.length >> 1] : null);

/** Keeps count of the device's picture, and says when the tools take too long for it. */
export class DeviceVideoMeter {
  path: DeviceVideoFacts["path"] = "direct";
  switches = 0;
  off: string | null = null;
  shots = { taken: 0, failed: 0 };
  private started = false;
  private before = { drawn: 0, skipped: 0 };
  private now = { drawn: 0, skipped: 0 };
  private ms: number[] = [];
  private timed = 0;
  private longest: number | null = null;
  private slow = 0;
  private startedAt = -Infinity;
  /** The most a picture may take: three quarters of the time until the next one. */
  readonly budget: number;

  constructor(fps: number) {
    this.budget = Math.round(7500 / (fps > 0 ? fps : 60)) / 10;
  }

  /** The decoder starts (again), this way. */
  start(path: DeviceVideoFacts["path"]): void {
    if (this.started && path !== this.path) this.switches++;
    this.started = true;
    this.startedAt = Date.now();
    this.path = path;
    this.before = { drawn: this.before.drawn + this.now.drawn, skipped: this.before.skipped + this.now.skipped };
    this.now = { drawn: 0, skipped: 0 };
    this.slow = 0;
  }

  /** The app's `g`. True: this device cannot keep up. */
  add([drawn, skipped, ms]: [number, number, number]): boolean {
    this.now = { drawn, skipped };
    this.timed++;
    this.longest = Math.max(this.longest ?? 0, ms);
    this.ms.push(ms);
    if (this.ms.length > KEPT) this.ms.shift();
    this.slow = ms > this.budget ? this.slow + 1 : 0;
    return this.slow >= SLOW_IN_A_ROW;
  }

  /** What `add` went by: the middle one of the last pictures timed, not of all that are kept. */
  get lately(): number | null {
    return middle(this.ms.slice(-SLOW_IN_A_ROW));
  }

  /** The decoder started a moment ago: there may be no picture to take yet. */
  get fresh(): boolean {
    return Date.now() - this.startedAt < FRESH_MS;
  }

  facts(): DeviceVideoFacts {
    return {
      path: this.path,
      switches: this.switches,
      drawn: this.before.drawn + this.now.drawn,
      skipped: this.before.skipped + this.now.skipped,
      ms: { timed: this.timed, median: middle(this.ms), longest: this.longest, budget: this.budget },
      off: this.off,
      shots: { ...this.shots },
    };
  }
}

/** The facts in one line, for the log and report.md. */
export function deviceVideoLine(f: DeviceVideoFacts): string {
  return [
    f.path === "shaders" ? "drawn with the picture tools" : "straight from the decoder",
    `changed ${f.switches} times`,
    `with the tools ${f.drawn} pictures drawn and ${f.skipped} skipped, ` +
      (f.ms.median === null ? "none timed" : `${f.ms.median} ms each (longest ${f.ms.longest}, ${f.ms.timed} timed, limit ${f.ms.budget})`),
    `tools turned off: ${f.off ?? "no"}`,
    `screenshots ${f.shots.taken}, failed ${f.shots.failed}`,
  ].join("; ");
}
