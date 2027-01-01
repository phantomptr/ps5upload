/**
 * Remote Play's picture decoded by the Android device itself, for a WebView that has no H.264
 * (#1358: the PlayStation Portal's, and devices without Google's WebView).
 *
 * The app's MainActivity (scripts/release/android-postinit-patch.sh, NativeVideo.kt) exposes
 * `window.PS5UploadVideo`: MediaCodec draws onto a surface that lies BEHIND the WebView. The page
 * keeps everything else (the session, sound, controls), and is see-through where the picture is.
 *
 * `AndroidVideoDecoder` has the shape of a WebCodecs VideoDecoder, so the stream feeds, watches and
 * restarts it as it does the browser's. Its frames carry a time and a size and no pixels: what the
 * page does with pixels, the app does for it (lib/androidVideoTools.ts: picture tools, screenshots).
 */

import type { DeviceVideo } from "../pad/watchPlayer";
import { safeGetItem } from "./safeStorage";

/** The activity's JavaScript interface. Answers are JSON text (`Report`). */
export interface AndroidVideoBridge {
  /** Whether a decoder here takes H.264 of this size. */
  supported(width: number, height: number): boolean;
  open(width: number, height: number, fps: number): void;
  /** One access unit (Annex B, base64). */
  feed(data: string, timestampUs: number, key: boolean): string;
  poll(): string;
  /** Where the picture goes, in the WebView's own pixels. */
  place(x: number, y: number, width: number, height: number): void;
  /** What is around the picture where the page is see-through: black, or the page's own colour. */
  black(on: boolean): void;
  close(): void;
  /** From 14.0.26 (lib/androidVideoTools.ts). */
  tools?(plan: string): void;
  shoot?(): void;
  /** "": not there yet, "-": it failed; else a piece of the PNG (base64), and "." after the last. */
  shotTaken?(): string;
}

export interface DeviceReport {
  /** "ok" (also while it is being made), "restart" (the surface came back: start over), "error". */
  s?: string;
  /** Access units waiting for the decoder. */
  q?: number;
  /** The times of the pictures shown since the last answer. */
  t?: number[];
  w?: number;
  h?: number;
  e?: string;
  /** The error came with the picture tools on. */
  f?: boolean;
  /** The picture tools are still being made ready: no picture can come yet. */
  b?: boolean;
  /** With the picture tools: pictures drawn, pictures skipped, ms the last timed one took. */
  g?: [number, number, number];
}

/** Forces this path on a device whose WebView could decode the stream (for trying it out). */
export const FORCE_KEY = "ps5upload.rp_native_video";
/** Pictures also have to be heard of while nothing is fed. */
const POLL_MS = 50;

export function androidVideoBridge(): AndroidVideoBridge | null {
  if (typeof window === "undefined") return null;
  const b = (window as unknown as { PS5UploadVideo?: AndroidVideoBridge }).PS5UploadVideo;
  return b && typeof b.feed === "function" ? b : null;
}

/** Whether the Android device itself decodes the stream at this size. */
export function androidDecodesAvc(width: number, height: number): boolean {
  try {
    return androidVideoBridge()?.supported(width, height) === true;
  } catch {
    return false;
  }
}

export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

function parse(text: string): DeviceReport {
  try {
    const r = JSON.parse(text) as DeviceReport | null;
    return r && typeof r === "object" ? r : { s: "error", e: "no answer" };
  } catch {
    return { s: "error", e: `not an answer: ${String(text).slice(0, 80)}` };
  }
}

/** An access unit as `AndroidVideoDecoder` takes it, also where the WebView has no WebCodecs. */
export function deviceChunk(type: EncodedVideoChunkType, timestamp: number, data: Uint8Array): EncodedVideoChunk {
  return {
    type,
    timestamp,
    duration: null,
    byteLength: data.length,
    copyTo: (to: AllowSharedBufferSource) => void (to as Uint8Array).set(data),
  } as EncodedVideoChunk;
}

/** A VideoDecoder whose pictures are on the screen when they are reported. */
export class AndroidVideoDecoder {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  decodeQueueSize = 0;
  private w = 0;
  private h = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly init: VideoDecoderInit,
    private readonly size: { width: number; height: number; fps: number },
    private readonly bridge: AndroidVideoBridge | null = androidVideoBridge(),
    private readonly heard?: (r: DeviceReport) => void,
  ) {}

  configure(_cfg?: VideoDecoderConfig): void {
    if (!this.bridge) throw new Error("no decoder: the app has no video bridge");
    this.w = this.size.width;
    this.h = this.size.height;
    this.bridge.open(this.size.width, this.size.height, this.size.fps);
    this.state = "configured";
    this.timer = setInterval(() => {
      if (this.bridge) this.take(this.bridge.poll());
    }, POLL_MS);
  }

  decode(chunk: EncodedVideoChunk): void {
    if (this.state !== "configured" || !this.bridge) return;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.take(this.bridge.feed(toBase64(data), chunk.timestamp, chunk.type === "key"));
  }

  close(): void {
    clearInterval(this.timer);
    if (this.state === "configured") {
      try {
        this.bridge?.close();
      } catch {
        // Gone with its activity.
      }
    }
    this.state = "closed";
  }

  private take(text: string): void {
    if (this.state !== "configured") return;
    const r = parse(text);
    this.heard?.(r);
    if (this.state !== "configured") return;
    this.decodeQueueSize = r.q ?? 0;
    if (r.w && r.h) {
      this.w = r.w;
      this.h = r.h;
    }
    for (const timestamp of r.t ?? []) {
      this.init.output({
        timestamp,
        displayWidth: this.w,
        displayHeight: this.h,
        codedWidth: this.w,
        codedHeight: this.h,
        format: "device",
        close() {},
      } as unknown as VideoFrame);
    }
    if (r.s === "error" || r.s === "restart") {
      this.close();
      this.init.error(new DOMException(r.s === "restart" ? "the picture's surface was made again" : r.e || "it failed", "EncodingError"));
    }
  }
}

// Attributes, not classes: React writes an element's whole class again when it changes.
const THROUGH = "data-rp-see-through";
const BEHIND = "data-rp-behind";

/**
 * Keeps the device's picture where `picture` (the stream's empty canvas) is on the page, and the page
 * see-through there: everything the canvas lies in loses its background, and with the player over the
 * whole window, what lies under it is hidden. Looked at again a few times a second, as the player moves
 * (full screen, the mini player, a turned phone).
 */
export class PictureWindow {
  private timer: ReturnType<typeof setInterval> | undefined;
  private at = "";
  private black = false;
  private through = new Set<Element>();
  private behind = new Set<Element>();

  constructor(
    private readonly picture: () => HTMLElement,
    /** The picture's width over its height. */
    private readonly shape: () => number = () => 16 / 9,
    private readonly bridge: AndroidVideoBridge | null = androidVideoBridge(),
  ) {}

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(this.look, 200);
    window.addEventListener("resize", this.look);
    this.look();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    window.removeEventListener("resize", this.look);
    this.mark(this.through, new Set(), THROUGH);
    this.mark(this.behind, new Set(), BEHIND);
    this.through = new Set();
    this.behind = new Set();
    this.around(false);
    this.put(0, 0, 0, 0);
  }

  readonly look = (): void => {
    const el = this.picture();
    const box = el.isConnected ? pictureIn(el.getBoundingClientRect(), getComputedStyle(el).objectFit, this.shape()) : null;
    const through = new Set<Element>();
    const behind = new Set<Element>();
    let stage: Element | null = null;
    if (box && box.width > 0 && box.height > 0) {
      for (let p = el.parentElement; p; p = p.parentElement) {
        through.add(p);
        if (!stage && p !== document.body && coversWindow(p)) stage = p;
      }
      if (stage) underStage(stage, behind);
      const k = window.devicePixelRatio || 1;
      this.put(Math.round(box.left * k), Math.round(box.top * k), Math.round(box.width * k), Math.round(box.height * k));
    } else this.put(0, 0, 0, 0);
    this.around(!!stage);
    this.mark(this.through, through, THROUGH);
    this.mark(this.behind, behind, BEHIND);
    this.through = through;
    this.behind = behind;
  };

  private put(x: number, y: number, w: number, h: number): void {
    const at = `${x},${y},${w},${h}`;
    if (at === this.at) return;
    this.at = at;
    try {
      this.bridge?.place(x, y, w, h);
    } catch {
      // Gone with its activity.
    }
  }

  /** The bars beside a picture over the whole window are black, as they are everywhere else. */
  private around(black: boolean): void {
    if (black === this.black) return;
    this.black = black;
    try {
      this.bridge?.black(black);
    } catch {
      // Gone with its activity.
    }
  }

  private mark(was: Set<Element>, now: Set<Element>, name: string): void {
    for (const e of was) if (!now.has(e)) e.removeAttribute(name);
    for (const e of now) if (!was.has(e)) e.setAttribute(name, "");
  }
}

/** Where the picture is in the canvas's box. A browser with container units (index.css, `rp-picture`)
 *  makes the canvas the picture's own size; an older one has it fill its place and fits what is in
 *  it, which the device's picture has to be told. */
export function pictureIn(box: DOMRect, fit: string, shape: number): { left: number; top: number; width: number; height: number } {
  const { left, top, width, height } = box;
  if ((fit !== "contain" && fit !== "cover") || !(shape > 0) || !height) return { left, top, width, height };
  const wide = width / height > shape;
  const byHeight = fit === "contain" ? wide : !wide;
  const w = byHeight ? height * shape : width;
  const h = byHeight ? height : width / shape;
  return { left: left + (width - w) / 2, top: top + (height - h) / 2, width: w, height: h };
}

/** A friend's game (pad/watchPlayer) shown by the device, where this WebView has no H.264: such a one
 *  takes none in a media element either, which can be asked at once. */
export function deviceVideoForGuests(): DeviceVideo | null {
  const here = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"');
  if ((here && safeGetItem(FORCE_KEY) !== "1") || !androidDecodesAvc(1280, 720)) return null;
  let place: PictureWindow | null = null;
  let shape = 16 / 9;
  return {
    open: (canvas, init, { w, h }) => {
      shape = w / h;
      place ??= new PictureWindow(() => canvas, () => shape);
      place.start();
      // A friend's game has no picture tools, whatever a stream before it had.
      androidVideoBridge()?.tools?.("");
      return new AndroidVideoDecoder(init, { width: w, height: h, fps: 60 }) as unknown as VideoDecoder;
    },
    chunk: deviceChunk,
    stop: () => place?.stop(),
  };
}

function coversWindow(e: Element): boolean {
  if (getComputedStyle(e).position !== "fixed") return false;
  const r = e.getBoundingClientRect();
  return r.left <= 1 && r.top <= 1 && r.right >= window.innerWidth - 1 && r.bottom >= window.innerHeight - 1;
}

const layer = (e: Element): number => Number.parseInt(getComputedStyle(e).zIndex, 10) || 0;

/** What the page has under a player that covers the window. What lies over it (dialogs, messages)
 *  has a higher layer, or comes later on the same one. */
function underStage(stage: Element, out: Set<Element>): void {
  for (let e: Element = stage; e.parentElement && e !== document.body; e = e.parentElement) {
    const mine = layer(e);
    let after = false;
    for (const s of e.parentElement.children) {
      if (s === e) after = true;
      else if (s.tagName !== "SCRIPT" && s.tagName !== "STYLE" && (layer(s) < mine || (layer(s) === mine && !after))) out.add(s);
    }
  }
}
