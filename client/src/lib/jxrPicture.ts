// A decoded PS5 screenshot (JPEG XR, usually HDR) as an ordinary 8-bit picture. The same steps as
// the desktop app's converter (src-tauri commands/screenshot_convert.rs, `decode_to_rgb8`), so a
// screenshot looks the same on a phone as on a computer: PQ or scRGB samples to linear light,
// BT.2020 to BT.709, extended Reinhard with the picture's own peak as white, sRGB.

/** What the decoder (the npm package jpegxr) gives. */
export interface JxrImage {
  width: number;
  height: number;
  pixelInfo: {
    channels: number;
    colorFormat: string;
    /** "8", "10", "16", "16Float", "32Float", … */
    bitDepth: string;
    bitsPerPixel: number;
    hasAlpha: boolean;
    bgr: boolean;
  };
  bytes: Uint8Array;
}

/** The JPEG XR signature, `II` or `MM`, 0xBC, version 1. */
export function isJxr(bytes: Uint8Array): boolean {
  const order = bytes[0] === bytes[1] && (bytes[0] === 0x49 || bytes[0] === 0x4d);
  return bytes.length >= 8 && order && bytes[2] === 0xbc && bytes[3] === 0x01;
}

/** SMPTE ST 2084: a PQ code in [0,1] as light, 1 = 100 nits (SDR white). */
function pqToLinear(code: number): number {
  const p = Math.pow(code, 1 / ((2523 / 4096) * 128));
  const num = Math.max(p - 3424 / 4096, 0);
  const den = (2413 / 4096) * 32 - (2392 / 4096) * 32 * p;
  return den <= 0 ? 0 : Math.pow(num / den, 1 / (2610 / 16384)) * 100;
}

function halfToFloat(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >> 10) & 0x1f;
  const mant = h & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return mant ? 0 : sign * 65504;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

function table(size: number, of: (i: number) => number): Float32Array {
  const t = new Float32Array(size);
  for (let i = 0; i < size; i++) t[i] = of(i);
  return t;
}

/** Steps of the curve's table, close enough together for less than one 8-bit step between two. */
const CURVE = 16384;

/** The decoded picture as RGBA, 8 bits each. Throws for a kind of picture a PS5 does not save. */
export function jxrToRgba({ width, height, pixelInfo, bytes }: JxrImage): Uint8ClampedArray<ArrayBuffer> {
  const { colorFormat, bitDepth, bitsPerPixel, bgr } = pixelInfo;
  const pixels = width * height;
  const step = bitsPerPixel / 8;
  const kind = `${colorFormat} ${bitDepth}`;
  if (!pixels || !Number.isInteger(step) || step < 3 || bytes.length < pixels * step) {
    throw new Error(`unsupported screenshot: ${width}x${height}, ${kind}, ${bitsPerPixel} bits`);
  }
  const out = new Uint8ClampedArray(pixels * 4);
  if (kind === "RGB 8") {
    for (let i = 0, p = 0, o = 0; i < pixels; i++, p += step, o += 4) {
      out[o] = bytes[bgr ? p + 2 : p];
      out[o + 1] = bytes[p + 1];
      out[o + 2] = bytes[bgr ? p : p + 2];
      out[o + 3] = 255;
    }
    return out;
  }

  // One pixel's light into `rgb`, 1 = SDR white, BT.709.
  const rgb = new Float32Array(3);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fromBt2020 = (r: number, g: number, b: number) => {
    rgb[0] = 1.6605 * r - 0.5876 * g - 0.0728 * b;
    rgb[1] = -0.1246 * r + 1.1329 * g - 0.0083 * b;
    rgb[2] = -0.0182 * r - 0.1006 * g + 1.1187 * b;
  };
  let read: (at: number) => void;
  if (kind === "RGB 10") {
    const light = table(1024, (i) => pqToLinear(i / 1023));
    read = (at) => {
      const v = view.getUint32(at, true);
      fromBt2020(light[(v >> 20) & 0x3ff], light[(v >> 10) & 0x3ff], light[v & 0x3ff]);
    };
  } else if (kind === "RGB 16" && step >= 6) {
    const light = table(65536, (i) => pqToLinear(i / 65535));
    read = (at) =>
      fromBt2020(
        light[view.getUint16(at, true)],
        light[view.getUint16(at + 2, true)],
        light[view.getUint16(at + 4, true)],
      );
  } else if (kind === "RGB 16Float" && step >= 6) {
    const light = table(65536, halfToFloat);
    read = (at) => {
      for (let c = 0; c < 3; c++) rgb[c] = light[view.getUint16(at + c * 2, true)];
    };
  } else if (kind === "RGB 32Float" && step >= 12) {
    read = (at) => {
      for (let c = 0; c < 3; c++) rgb[c] = view.getFloat32(at + c * 4, true);
    };
  } else {
    throw new Error(`unsupported screenshot: ${kind}, ${bitsPerPixel} bits`);
  }

  let white = 1;
  for (let i = 0, p = 0; i < pixels; i++, p += step) {
    read(p);
    if (rgb[0] > white) white = rgb[0];
    if (rgb[1] > white) white = rgb[1];
    if (rgb[2] > white) white = rgb[2];
  }
  const w2 = white * white;
  const curve = new Uint8Array(CURVE + 1);
  for (let i = 0; i <= CURVE; i++) {
    const t = i / CURVE;
    const s = t <= 0.0031308 ? 12.92 * t : 1.055 * Math.pow(t, 1 / 2.4) - 0.055;
    curve[i] = Math.floor(s * 255 + 0.5);
  }
  const tone = (c: number) => (c > 0 ? curve[Math.min(CURVE, Math.round(((c * (1 + c / w2)) / (1 + c)) * CURVE))] : 0);
  for (let i = 0, p = 0, o = 0; i < pixels; i++, p += step, o += 4) {
    read(p);
    out[o] = tone(rgb[0]);
    out[o + 1] = tone(rgb[1]);
    out[o + 2] = tone(rgb[2]);
    out[o + 3] = 255;
  }
  return out;
}
