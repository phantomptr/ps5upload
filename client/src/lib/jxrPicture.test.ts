import jpegxr from "jpegxr";
import { describe, expect, it } from "vitest";

import { HDR_JXR, SDR_JXR } from "./jxrFixtures";
import { isJxr, jxrToRgba, type JxrImage } from "./jxrPicture";

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
/** x, y, and the colour the desktop app's converter gives there (screenshot_convert.rs). */
type Spot = [x: number, y: number, r: number, g: number, b: number];

async function check(b64: string, spots: Spot[]) {
  const image = (await jpegxr()).decode(bytes(b64));
  expect([image.width, image.height]).toEqual([16, 16]);
  const rgba = jxrToRgba(image);
  for (const [x, y, ...want] of spots) {
    const got = [...rgba.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
    for (const c of [0, 1, 2]) expect(Math.abs(got[c] - want[c]), `${x},${y}: ${got}`).toBeLessThanOrEqual(1);
    expect(got[3]).toBe(255);
  }
}

/** One row of raw samples, as the decoder gives them. */
function row(bitDepth: string, bitsPerPixel: number, data: ArrayBufferView, width: number): JxrImage {
  const pixelInfo = { channels: 3, colorFormat: "RGB", bitDepth, bitsPerPixel, hasAlpha: false, bgr: false };
  return { width, height: 1, pixelInfo, bytes: new Uint8Array(data.buffer) };
}

describe("a PS5 screenshot as an ordinary picture", () => {
  it("an HDR one looks as the desktop app's converter makes it", () =>
    check(HDR_JXR, [
      [0, 0, 0, 0, 0],
      [8, 1, 148, 149, 150],
      [15, 2, 250, 251, 251],
      [15, 6, 255, 0, 0],
      [12, 10, 0, 232, 0],
      [15, 14, 0, 0, 251],
    ]));

  it("an SDR one keeps its colours", () =>
    check(SDR_JXR, [
      [0, 0, 0, 0, 0],
      [8, 1, 107, 107, 108],
      [15, 6, 205, 62, 63],
      [12, 10, 48, 162, 48],
      [15, 14, 58, 59, 202],
    ]));

  it("16-bit samples (a 4K capture) are the same light as 10-bit ones", () => {
    const codes = [0, 200, 400, 520, 700, 1023];
    const ten = new Uint32Array(codes.map((c) => (c << 20) | (c << 10) | c));
    const sixteen = new Uint16Array(codes.flatMap((c) => Array(3).fill(Math.round((c / 1023) * 65535))));
    const a = jxrToRgba(row("10", 32, ten, codes.length));
    const b = jxrToRgba(row("16", 48, sixteen, codes.length));
    for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThanOrEqual(1);
    // Darker to brighter, and the brightest is white.
    expect(a[4]).toBeLessThan(a[8]);
    expect(b[(codes.length - 1) * 4]).toBe(255);
  });

  it("floating point samples are light already", () => {
    const image = row("32Float", 96, new Float32Array([0, 0, 0, 1, 1, 1, 0.5, 0.5, 0.5]), 3);
    expect([...jxrToRgba(image)].filter((_, i) => i % 4 === 0)).toEqual([0, 255, 188]);
  });

  it("refuses what it cannot read instead of showing noise", () => {
    expect(() => jxrToRgba(row("16Fixed", 48, new Uint16Array(3), 1))).toThrow(/unsupported/);
    expect(() => jxrToRgba(row("16", 48, new Uint16Array(3), 2))).toThrow(/unsupported/);
  });

  it("knows a JPEG XR file by its first bytes", () => {
    expect(isJxr(bytes(HDR_JXR))).toBe(true);
    expect(isJxr(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))).toBe(false);
    expect(isJxr(new Uint8Array([0x49, 0x49, 0xbc]))).toBe(false);
  });
});
