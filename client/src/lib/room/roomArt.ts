// Play Rooms: a game's cover on a card of the public list, as a blur. The host's engine sends the
// hub a "blur code" (24 bytes: the cover's average colour and a few low-frequency components,
// engine `room_art.rs` has the format); the list carries a short id per card and the codes are
// asked for once per game (`GET /rooms/art`), kept on this device, and drawn here.
//
// A code comes from a stranger. Nothing of it is ever handed to an image element: this file reads
// the 24 bytes as numbers, works out 32 x 32 pixels itself and writes its own picture (a BMP it
// builds byte by byte). Anything that is not exactly a code gives no picture, never an error.

import { safeGetItem, safeSetItem } from "../safeStorage";
import { fetchArt, type HubOptions, type RoomsSource } from "./hubRooms";

const GRID = 32;
const CODE_BYTES = 24;
const FORMAT = 1;
const CODE_TEXT = /^[A-Za-z0-9_-]{1,48}$/;
const ID_TEXT = /^[A-Za-z0-9_-]{10}$/;
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** The components kept for `order` (`kx + ky` from 1 to it), in the order they are stored. */
function components(order: number): [number, number][] {
  const out: [number, number][] = [];
  for (let ky = 0; ky <= order; ky++) for (let kx = 0; kx + ky <= order; kx++) if (kx + ky > 0) out.push([kx, ky]);
  return out;
}
const LUMA = components(5);
const CHROMA = components(3);

let cosTable: Float64Array[] | null = null;
/** cos(pi * (2x + 1) * k / 64) for k in 0..6, x in 0..32. */
function cosines(): Float64Array[] {
  if (!cosTable) {
    cosTable = [];
    for (let k = 0; k < 6; k++) {
      const row = new Float64Array(GRID);
      for (let x = 0; x < GRID; x++) row[x] = Math.cos((Math.PI * (2 * x + 1) * k) / (2 * GRID));
      cosTable.push(row);
    }
  }
  return cosTable;
}

/** A code's bytes; null unless it is base64url text of exactly a code's length. */
function codeBytes(code: unknown): Uint8Array | null {
  if (typeof code !== "string" || !CODE_TEXT.test(code) || code.length !== (CODE_BYTES * 4) / 3) return null;
  const out = new Uint8Array(CODE_BYTES);
  for (let i = 0, o = 0; i < code.length; i += 4) {
    const n = (B64URL.indexOf(code[i]) << 18) | (B64URL.indexOf(code[i + 1]) << 12) | (B64URL.indexOf(code[i + 2]) << 6) | B64URL.indexOf(code[i + 3]);
    out[o++] = (n >> 16) & 255;
    out[o++] = (n >> 8) & 255;
    out[o++] = n & 255;
  }
  return out;
}

/**
 * The picture a code stands for: 32 x 32 pixels, 3 bytes each (red, green, blue), always that
 * size. Null for anything that is not a code (wrong length, another format, not text).
 */
export function decodeArt(code: unknown): Uint8Array | null {
  const b = codeBytes(code);
  if (!b || b[0] !== FORMAT) return null;
  const cos = cosines();
  // Each stored value is 0..15: `q + 8` with q from -7 to 7 (0 reads as -7), as a share of the range.
  const value = (i: number): number => {
    const byte = b[5 + (i >> 1)];
    const q = (i % 2 === 0 ? byte >> 4 : byte & 15) - 8;
    return Math.max(-7, Math.min(7, q)) / 7;
  };
  const lumaRange = ((b[4] >> 4) + 1) * 8;
  const chromaRange = ((b[4] & 15) + 1) * 8;
  const luma = LUMA.map((_, i) => value(i) * lumaRange);
  const cb = CHROMA.map((_, i) => value(LUMA.length + i) * chromaRange);
  const cr = CHROMA.map((_, i) => value(LUMA.length + CHROMA.length + i) * chromaRange);
  const out = new Uint8Array(GRID * GRID * 3);
  const byteOf = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      let l = b[1];
      let u = b[2] - 128;
      let v = b[3] - 128;
      for (let i = 0; i < LUMA.length; i++) l += luma[i] * cos[LUMA[i][0]][x] * cos[LUMA[i][1]][y];
      for (let i = 0; i < CHROMA.length; i++) {
        const basis = cos[CHROMA[i][0]][x] * cos[CHROMA[i][1]][y];
        u += cb[i] * basis;
        v += cr[i] * basis;
      }
      const o = (y * GRID + x) * 3;
      out[o] = byteOf(l + 1.402 * v);
      out[o + 1] = byteOf(l - 0.344136 * u - 0.714136 * v);
      out[o + 2] = byteOf(l + 1.772 * u);
    }
  }
  return out;
}

function base64(bytes: Uint8Array): string {
  const std = `${B64URL.slice(0, 62)}+/`;
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    s += std[(n >> 18) & 63] + std[(n >> 12) & 63] + (i + 1 < bytes.length ? std[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? std[n & 63] : "=");
  }
  return s;
}

/** 32 x 32 RGB pixels as a picture every browser draws (a 24-bit BMP: a header and the pixels). */
function bmpDataUrl(rgb: Uint8Array): string {
  const head = 54;
  const out = new Uint8Array(head + GRID * GRID * 3);
  const le = (at: number, v: number, n: number) => {
    for (let i = 0; i < n; i++) out[at + i] = (v >> (8 * i)) & 255;
  };
  out[0] = 0x42;
  out[1] = 0x4d;
  le(2, out.length, 4);
  le(10, head, 4);
  le(14, 40, 4);
  le(18, GRID, 4);
  le(22, GRID, 4);
  le(26, 1, 2);
  le(28, 24, 2);
  le(34, GRID * GRID * 3, 4);
  le(38, 2835, 4);
  le(42, 2835, 4);
  // Rows go bottom to top, each pixel blue, green, red (a row of 32 needs no padding).
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const from = (y * GRID + x) * 3;
      const to = head + ((GRID - 1 - y) * GRID + x) * 3;
      out[to] = rgb[from + 2];
      out[to + 1] = rgb[from + 1];
      out[to + 2] = rgb[from];
    }
  }
  return `data:image/bmp;base64,${base64(out)}`;
}

const drawn = new Map<string, string | null>();
/** A code's picture as an image address made here (never the code itself); null: not a code. */
export function artImage(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const had = drawn.get(code);
  if (had !== undefined) return had;
  const rgb = decodeArt(code);
  const url = rgb ? bmpDataUrl(rgb) : null;
  if (drawn.size >= 400) drawn.clear();
  drawn.set(code, url);
  return url;
}

/** Where the codes are kept on this device, and how many. */
const STORE_KEY = "ps5upload.rooms.art";
const STORE_MAX = 300;
/** An id the hub had no code for is not asked about again for this long. */
const ASK_AGAIN_MS = 10 * 60_000;

export interface ArtBookDeps {
  read?: () => string | null;
  write?: (text: string) => void;
  now?: () => number;
}

/**
 * The codes this device knows, by art id: kept across visits (a few hundred at most, the oldest
 * forgotten first), and filled from the hub with at most one ask per list.
 */
export function artBook(deps: ArtBookDeps = {}) {
  const read = deps.read ?? (() => safeGetItem(STORE_KEY));
  const write = deps.write ?? ((text: string) => safeSetItem(STORE_KEY, text));
  const now = deps.now ?? (() => Date.now());
  let known: Map<string, string> | null = null;
  // Ids asked for and not given (a room that just closed), and sources without the lookup.
  const asked = new Map<string, number>();
  const without = new Map<string, number>();

  const codes = (): Map<string, string> => {
    if (known) return known;
    known = new Map();
    try {
      const v: unknown = JSON.parse(read() ?? "[]");
      if (Array.isArray(v)) {
        for (const e of v.slice(-STORE_MAX)) {
          if (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string" && ID_TEXT.test(e[0]) && CODE_TEXT.test(e[1])) known.set(e[0], e[1]);
        }
      }
    } catch {
      // Unreadable: start empty.
    }
    return known;
  };
  const keep = (found: Record<string, string>) => {
    const m = codes();
    let changed = false;
    for (const [id, code] of Object.entries(found)) {
      if (!ID_TEXT.test(id) || !CODE_TEXT.test(code) || m.get(id) === code) continue;
      m.delete(id);
      m.set(id, code);
      changed = true;
    }
    if (!changed) return;
    while (m.size > STORE_MAX) m.delete(m.keys().next().value as string);
    try {
      write(JSON.stringify([...m]));
    } catch {
      // Not kept this time: asked again on the next visit.
    }
  };

  return {
    /** The code for an id, if this device has it. */
    code(id: string | null | undefined): string | null {
      return (id && codes().get(id)) || null;
    },
    /**
     * The codes for these ids: what is kept, and for the rest one ask of the hub (none when
     * every id is kept, was asked lately, or the hub has no lookup). Never throws; an ask that
     * fails just leaves those cards with their letter.
     */
    async load(src: RoomsSource, ids: (string | null | undefined)[], o: HubOptions = {}): Promise<Record<string, string>> {
      const m = codes();
      const want = [...new Set(ids.filter((id): id is string => typeof id === "string" && ID_TEXT.test(id)))];
      const t = now();
      const missing = want.filter((id) => !m.has(id) && t - (asked.get(id) ?? -Infinity) >= ASK_AGAIN_MS).slice(0, 64);
      if (missing.length && t - (without.get(src.base) ?? -Infinity) >= ASK_AGAIN_MS) {
        if (asked.size > 2000) asked.clear();
        for (const id of missing) asked.set(id, t);
        try {
          const r = await fetchArt(src, missing, o);
          if (typeof r === "object") keep(r);
          else if (r === "old_hub") without.set(src.base, t);
        } catch {
          // As if there were none.
        }
      }
      const out: Record<string, string> = {};
      for (const id of want) {
        const code = m.get(id);
        if (code) out[id] = code;
      }
      return out;
    },
  };
}

/** This device's codes. */
export const roomArt = artBook();
