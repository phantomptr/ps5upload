// Remote Play picture tools: sharpening, upscaling, brightness, contrast, saturation and a 21:9
// crop, done on the GPU (WebGL 2) as each decoded frame is drawn. The stream draws every frame
// through here straight onto its own canvas, so the page, its fit layout, screenshots and clips
// all see the result. With every tool off it is one plain pass: the picture looks as it did with
// the 2D canvas. "Sharp pixels" is CSS (image-rendering) and needs nothing here.
//
// Sharpening is RCAS and upscaling is EASU then RCAS, from AMD FidelityFX Super Resolution 1
// (ffx_fsr1.h, MIT, Advanced Micro Devices; LICENSES/FidelityFX-FSR-MIT.txt), ported to GLSL ES
// 3.0. It is plain shader code, so it runs the same on any GPU with WebGL 2.

import type { Network } from "./rpNetwork";
import type { Work } from "./rpPace";

/** Sharpening and upscaling: none, sharpen at the picture's own size (RCAS), FSR 1 (EASU up to the
 *  picture's size on screen, then RCAS), or a small neural network up to that size, then RCAS. */
export type Enhance = "off" | "sharpen" | "fsr" | "smart";

export interface PictureTools {
  enhance: Enhance;
  /** 0–100: how much Sharpen and FSR sharpen. */
  sharpen: number;
  /** -50–50 each; 0 = unchanged. */
  brightness: number;
  contrast: number;
  saturation: number;
  /** Keep only the middle 21:9 band (a game letterboxed for ultrawide, on an ultrawide). */
  crop219: boolean;
  /** Scale with hard edges (retro games): CSS only. */
  pixelated: boolean;
  /** Soft, dark backgrounds without the steps the video's few shades leave in them. */
  deband: boolean;
  /** Nobody chose this: what a new install starts with. It only upscales where the graphics chip was
   *  timed and is fast enough, and says nothing when it is not. */
  auto: boolean;
}

export const DEFAULT_PICTURE: PictureTools = {
  enhance: "off",
  sharpen: 0,
  brightness: 0,
  contrast: 0,
  saturation: 0,
  crop219: false,
  pixelated: false,
  deband: false,
  auto: false,
};

/** What a new install starts with. A phone's screen is hardly larger than the stream, and it runs on a
 *  battery: the picture as it comes. */
export function firstPicture(phone: boolean): PictureTools {
  return phone ? DEFAULT_PICTURE : { ...DEFAULT_PICTURE, enhance: "smart", auto: true };
}

/** The two choices above the detailed settings: as sharp as this device has time for, or as it comes. */
export type Look = "sharpest" | "plain";

export function withLook(p: PictureTools, look: Look): PictureTools {
  return look === "plain" ? DEFAULT_PICTURE : { ...p, enhance: "smart", sharpen: 0, pixelated: false, auto: false };
}

/** Which of the two these tools are; null for a mix of the person's own. */
export function lookOf(p: PictureTools): Look | null {
  if (p.enhance === "smart" && p.sharpen === 0 && !p.pixelated) return "sharpest";
  return needsPass(p) || p.pixelated ? null : "plain";
}

/** Whether any tool changes the picture (pixelated is CSS): with none, the plain pass. */
export function needsPass(p: PictureTools): boolean {
  return (
    sharpens(p) || debands(p) || p.brightness !== 0 || p.contrast !== 0 || p.saturation !== 0 || p.crop219
  );
}

/** Sharpening or upscaling is on (sharp pixels wants the pixels as they are). */
export function sharpens(p: PictureTools): boolean {
  return p.enhance !== "off" && !p.pixelated;
}

/** Debanding is on (sharp pixels wants the pixels as they are). */
export function debands(p: PictureTools): boolean {
  return p.deband && !p.pixelated;
}

/** Upscaling is asked for and can apply. */
export function upscales(p: PictureTools): boolean {
  return (p.enhance === "fsr" || p.enhance === "smart") && !p.pixelated;
}

/** The most work these tools ask of the graphics chip (rpPace.ts). */
export function workOf(p: PictureTools): Work {
  if (!upscales(p)) return 0;
  return p.enhance === "smart" ? 3 : 1;
}

/** The tools as they are drawn when the device only has time for `work`: first the
 *  network gives way to a smaller one and to FSR 1, then both to the picture as it is. The colours and the crop always stay. */
export function eased(p: PictureTools, work: Work): PictureTools {
  // Which of the two networks is the drawing's own business (RemotePlayStream.useNetwork).
  if (work >= 2 || work >= workOf(p)) return p;
  return { ...p, enhance: work === 1 ? "fsr" : "off" };
}

/** RCAS's sharpness in stops for a 0–100 strength: 0 is FSR's mild 2 stops, 100 its strongest. */
export function rcasStops(strength: number): number {
  return 2 - (2 * Math.min(100, Math.max(0, strength))) / 100;
}

/** Most an upscale goes: per side, and in all (4K). */
const UPSCALE_MAX_SIDE = 3;
const UPSCALE_MAX_PIXELS = 3840 * 2160;

/**
 * The size to upscale a `src` picture to, for a box of `box` device pixels on screen, or null
 * when it would gain nothing (the box is not at least 1.1× the picture). Never smaller than the
 * picture; at most 3× per side and 3840×2160 in all.
 */
export function upscaleSize(
  src: { w: number; h: number },
  box: { w: number; h: number } | null,
): { w: number; h: number } | null {
  if (!box || src.w <= 0 || src.h <= 0) return null;
  if (box.w < src.w * 1.1 && box.h < src.h * 1.1) return null;
  let w = Math.min(Math.max(box.w, src.w), src.w * UPSCALE_MAX_SIDE);
  let h = Math.min(Math.max(box.h, src.h), src.h * UPSCALE_MAX_SIDE);
  if (w * h > UPSCALE_MAX_PIXELS) {
    const k = Math.sqrt(UPSCALE_MAX_PIXELS / (w * h));
    w = Math.max(src.w, w * k);
    h = Math.max(src.h, h * k);
  }
  return { w: Math.round(w), h: Math.round(h) };
}

/** The part of a `w`×`h` frame shown: all of it, or the middle 21:9 band. */
export function cropRect(w: number, h: number, crop219: boolean): { y: number; h: number } {
  if (!crop219) return { y: 0, h };
  const band = Math.min(h, Math.round((w * 9) / 21 / 2) * 2);
  return { y: Math.round((h - band) / 2), h: band };
}

const ENHANCE: ReadonlyArray<Enhance> = ["off", "sharpen", "fsr", "smart"];

/** A stored setting, checked (anything odd is the default). Settings saved before Sharpening
 *  and upscaling was one choice keep their look: the Upscale switch is FSR, a sharpen amount
 *  alone is Sharpen. */
export function readPicture(v: unknown): PictureTools {
  const o = (v ?? {}) as Record<string, unknown>;
  const n = (x: unknown, lo: number, hi: number) =>
    typeof x === "number" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, Math.round(x))) : 0;
  const sharpen = n(o.sharpen, 0, 100);
  const enhance: Enhance = ENHANCE.includes(o.enhance as Enhance)
    ? (o.enhance as Enhance)
    : o.upscale === true
      ? "fsr"
      : sharpen > 0
        ? "sharpen"
        : "off";
  return {
    enhance,
    sharpen,
    brightness: n(o.brightness, -50, 50),
    contrast: n(o.contrast, -50, 50),
    saturation: n(o.saturation, -50, 50),
    crop219: o.crop219 === true,
    pixelated: o.pixelated === true,
    deband: o.deband === true,
    auto: o.auto === true,
  };
}

/** The part of the input texture the colour pass reads, as (x, y, width, height) in 0..1: the
 *  picture's rows (`crop`, in rows of an `h`-row picture), within the planes' `vis` when the
 *  planes are a coded copy larger than the picture. */
export function srcRect(
  frame: TexImageSource | Planes,
  h: number,
  crop: { y: number; h: number },
): [number, number, number, number] {
  if (!isPlanes(frame)) return [0, crop.y / h, 1, crop.h / h];
  const v = frame.vis;
  const sy = v.h / h;
  return [v.x / frame.w, (v.y + crop.y * sy) / frame.h, v.w / frame.w, (crop.h * sy) / frame.h];
}

/** A decoded frame's pixels as YUV planes in memory (VideoFrame.copyTo), drawn by the colour
 *  pass itself: WebKitGTK hands the stream's frames over as NV12 in system memory and converts
 *  them on the CPU when they are given to texImage2D, which costs it a 1080p frame's whole time
 *  at 60 fps. Uploading the planes as they are and converting on the GPU costs a few ms. */
export type PlaneFormat = "NV12" | "I420";

export interface Planes {
  format: PlaneFormat;
  /** The planes' size in pixels (the chroma ones half of it rounded up): the visible picture,
   *  or the decoder's whole coded frame when PlaneReader copies that (`vis` is then within it). */
  w: number;
  h: number;
  /** Where the picture is in the planes: all of them, or the visible part of a coded copy. */
  vis: { x: number; y: number; w: number; h: number };
  /** Whether the copy wrote the planes' last rows (PlaneReader's end marks were overwritten). */
  complete: boolean;
  /** For a copy that is not complete: how many rows of the luma plane and of the last chroma
   *  plane it wrote, as far as the marks tell (a count under the marked tail reads as the
   *  tail's start). Absent for a complete copy. */
  written?: { luma: number; chroma: number; lumaRows: number; chromaRows: number };
  data: Uint8Array;
  layout: ReadonlyArray<{ offset: number; stride: number }>;
  colorSpace: { matrix?: string | null; fullRange?: boolean | null } | null;
}

/** Whether a VideoFrame format is one the colour pass reads as planes. */
export function isPlaneFormat(f: string | null | undefined): f is PlaneFormat {
  return f === "NV12" || f === "I420";
}

/** A layout for a `w`×`h` frame's planes (Y, then UV or U and V), and the bytes it takes: what
 *  copyTo is asked to write, so the upload knows every row's place. Tightly packed, or with each
 *  row's stride rounded up to `align` bytes (PlaneReader's "padded" mode). */
export function planeLayout(
  format: PlaneFormat,
  w: number,
  h: number,
  align = 1,
): { layout: Array<{ offset: number; stride: number }>; size: number } {
  const up = (n: number) => Math.ceil(n / align) * align;
  const cw = Math.ceil(w / 2);
  const ch = Math.ceil(h / 2);
  const ys = up(w);
  const y = ys * h;
  if (format === "NV12") {
    const cs = up(cw * 2);
    return { layout: [{ offset: 0, stride: ys }, { offset: y, stride: cs }], size: y + cs * ch };
  }
  const cs = up(cw);
  return {
    layout: [{ offset: 0, stride: ys }, { offset: y, stride: cs }, { offset: y + cs * ch, stride: cs }],
    size: y + 2 * cs * ch,
  };
}

/** The row alignment PlaneReader's "padded" mode asks for: what a GPU decoder's own surfaces
 *  commonly use (a 1920-wide frame sits in 2048-byte rows). On one Linux PC a 1080p copy left
 *  its bottom 67 rows unwritten, 1080 × (1 − 1920/2048) of them, as if the copy counted rows in
 *  the decoder's stride but wrote them in ours; 720p (1280, already a multiple) copied whole.
 *
 *  #996 (WebKitGTK 2.52, RX 560, vah264dec/vah265dec) showed the padded copy stops at the same
 *  row (1012 of 1080, chroma 506 of 540), and WebKitGTK's source says why: its copyTo bounds each
 *  source plane by the plane size of a tightly packed frame (from the caps) divided by the
 *  decoder's real stride (from the buffer), so rows past floor(1920 × 1080 / 2048) are never
 *  read, whatever layout or rect the page asks for. Such frames are drawn as frames. */
export const PADDED_STRIDE_ALIGN = 256;

/** Whether a "padded" copy of a `w`-wide frame would ask for other strides than the packed one. */
export function paddingChangesStride(w: number): boolean {
  return w % PADDED_STRIDE_ALIGN !== 0;
}

/** Rows above the last that PlaneReader also marks (their first bytes), to tell how far a copy
 *  that stops short got: enough for the 67 rows seen, and a few more. */
const MARKED_TAIL_ROWS = 128;
/** Bytes marked at the start of each of those rows. */
const TAIL_MARK_BYTES = 16;

/** The byte a copy must overwrite at `i` of a row PlaneReader marks: a sequence no decoded
 *  row matches. */
function endMark(i: number): number {
  return (i * 73 + 41) & 255;
}

/** Copies frames' planes out (VideoFrame.copyTo) into one buffer kept between frames, so a
 *  stream allocates nothing per frame. One copy at a time: read() again only after the last
 *  one's planes were drawn.
 *
 *  Each copy's last luma row and last row of the last chroma plane are marked first, so a copy
 *  that stops short is seen (`complete` false) instead of drawn: a Linux app's 1080p stream
 *  came back with its bottom ~67 rows never written, a green band under the picture (all-zero
 *  YUV). `mode` "coded" copies the decoder's whole coded frame (1920×1088 for 1080p H.264) and
 *  leaves the visible part to the drawing, for a copy-out that only goes wrong on a visible
 *  rect smaller than the coded one. `mode` "padded" copies the visible rect into rows of
 *  PADDED_STRIDE_ALIGN bytes, for a copy-out that counts rows in the decoder's own stride.
 *  The first bytes of the rows above the last ones are marked too, so a short copy says how
 *  many rows it wrote (`written`), for the log. */
export class PlaneReader {
  private buf = new Uint8Array(0);
  mode: "visible" | "coded" | "padded" = "visible";

  /** Whether the coded frame is larger than the visible one, so "coded" would copy otherwise. */
  static codedDiffers(frame: VideoFrame): boolean {
    const r = frame.visibleRect;
    return !!r && (r.x !== 0 || r.y !== 0 || r.width !== frame.codedWidth || r.height !== frame.codedHeight);
  }

  /** The frame's pixels as planes, or null when it is not NV12/I420. */
  async read(frame: VideoFrame): Promise<Planes | null> {
    const format = frame.format;
    if (!isPlaneFormat(format)) return null;
    const r = frame.visibleRect;
    const visible = { x: r?.x ?? 0, y: r?.y ?? 0, w: r?.width ?? frame.codedWidth, h: r?.height ?? frame.codedHeight };
    const coded = this.mode === "coded";
    const w = coded ? frame.codedWidth : visible.w;
    const h = coded ? frame.codedHeight : visible.h;
    const vis = coded ? visible : { x: 0, y: 0, w, h };
    const { layout, size } = planeLayout(format, w, h, this.mode === "padded" ? PADDED_STRIDE_ALIGN : 1);
    if (this.buf.byteLength < size) this.buf = new Uint8Array(size);
    const rows = endRows(format, w, h, layout);
    for (const row of rows) for (let i = 0; i < row.len; i++) this.buf[row.at + i] = endMark(i);
    const tails = tailRows(format, w, h, layout);
    for (const t of tails) for (let r = t.from; r < t.rows - 1; r++) this.markTail(t, r);
    const rect = coded ? { x: 0, y: 0, width: w, height: h } : { x: visible.x, y: visible.y, width: w, height: h };
    await frame.copyTo(this.buf, { rect, layout });
    const complete = rows.every((row) => {
      for (let i = 0; i < row.len; i++) if (this.buf[row.at + i] !== endMark(i)) return true;
      return false;
    });
    const planes: Planes = { format, w, h, vis, complete, data: this.buf, layout, colorSpace: frame.colorSpace };
    if (!complete) {
      const [luma, chroma] = tails.map((t, k) => this.rowsWritten(t, rows[k]));
      planes.written = { luma, chroma, lumaRows: tails[0].rows, chromaRows: tails[1].rows };
    }
    if (coded && complete) repeatChromaEdges(planes);
    return planes;
  }

  private markTail(t: TailRows, r: number): void {
    const at = t.offset + r * t.stride;
    for (let i = 0; i < t.len; i++) this.buf[at + i] = endMark(i + r);
  }

  /** Rows the copy wrote in one plane: one past the lowest marked row it overwrote. */
  private rowsWritten(t: TailRows, last: { at: number; len: number }): number {
    for (let i = 0; i < last.len; i++) if (this.buf[last.at + i] !== endMark(i)) return t.rows;
    for (let r = t.rows - 2; r >= t.from; r--) {
      const at = t.offset + r * t.stride;
      for (let i = 0; i < t.len; i++) if (this.buf[at + i] !== endMark(i + r)) return r + 1;
    }
    return t.from;
  }
}

/** The rows above the last that PlaneReader marks in the luma plane and the last chroma plane. */
interface TailRows {
  offset: number;
  stride: number;
  /** The plane's rows, the first marked one, and the bytes marked in each. */
  rows: number;
  from: number;
  len: number;
}

function tailRows(
  format: PlaneFormat,
  w: number,
  h: number,
  layout: ReadonlyArray<{ offset: number; stride: number }>,
): [TailRows, TailRows] {
  const ch = Math.ceil(h / 2);
  const cw = Math.ceil(w / 2);
  const last = layout[layout.length - 1];
  const tail = (offset: number, stride: number, rows: number, rowLen: number): TailRows => ({
    offset,
    stride,
    rows,
    from: Math.max(0, rows - 1 - MARKED_TAIL_ROWS),
    len: Math.min(rowLen, TAIL_MARK_BYTES),
  });
  return [tail(layout[0].offset, layout[0].stride, h, w), tail(last.offset, last.stride, ch, format === "NV12" ? cw * 2 : cw)];
}

/** A coded copy's chroma next to the picture, made the picture's own edge. The colour pass reads
 *  luma and chroma at one coordinate with linear filtering, so the picture's last luma row reads
 *  a quarter of its chroma from the row after the picture's last: padding in a coded copy
 *  (zeros there are a green line along the edge), where a visible copy ends and the texture's
 *  edge repeats. The same on each side the picture does not reach. */
function repeatChromaEdges(p: Planes): void {
  const cw = Math.ceil(p.w / 2);
  const ch = Math.ceil(p.h / 2);
  const x0 = Math.floor(p.vis.x / 2);
  const y0 = Math.floor(p.vis.y / 2);
  const x1 = Math.min(cw, Math.ceil((p.vis.x + p.vis.w) / 2)) - 1;
  const y1 = Math.min(ch, Math.ceil((p.vis.y + p.vis.h) / 2)) - 1;
  if (x1 < x0 || y1 < y0) return;
  const px = p.format === "NV12" ? 2 : 1;
  const d = p.data;
  for (let i = 1; i < p.layout.length; i++) {
    const { offset, stride } = p.layout[i];
    if (x0 > 0 || x1 + 1 < cw) {
      for (let y = y0; y <= y1; y++) {
        const row = offset + y * stride;
        for (let b = 0; b < px; b++) {
          if (x1 + 1 < cw) d[row + (x1 + 1) * px + b] = d[row + x1 * px + b];
          if (x0 > 0) d[row + (x0 - 1) * px + b] = d[row + x0 * px + b];
        }
      }
    }
    // Whole rows, the columns just written with them.
    const len = cw * px;
    if (y1 + 1 < ch) d.copyWithin(offset + (y1 + 1) * stride, offset + y1 * stride, offset + y1 * stride + len);
    if (y0 > 0) d.copyWithin(offset + (y0 - 1) * stride, offset + y0 * stride, offset + y0 * stride + len);
  }
}

/** The rows PlaneReader marks: the luma plane's last and the last chroma plane's last. */
function endRows(
  format: PlaneFormat,
  w: number,
  h: number,
  layout: ReadonlyArray<{ offset: number; stride: number }>,
): Array<{ at: number; len: number }> {
  const cw = Math.ceil(w / 2);
  const ch = Math.ceil(h / 2);
  const last = layout[layout.length - 1];
  return [
    { at: layout[0].offset + (h - 1) * layout[0].stride, len: w },
    { at: last.offset + (ch - 1) * last.stride, len: format === "NV12" ? cw * 2 : cw },
  ];
}

/** Whether a copy came back empty: every sampled chroma byte 0, which draws as solid green.
 *  Real pictures (black ones too) sit around 128 in chroma, so a run of these means the
 *  copy out isn't giving us the frame (#656: a Linux PC's WebKitGTK decoder). */
export function chromaBlank(p: Planes): boolean {
  const l = p.layout[1];
  if (!l) return false;
  const cw = Math.ceil(p.w / 2);
  const ch = Math.ceil(p.h / 2);
  const rowBytes = p.format === "NV12" ? cw * 2 : cw;
  for (let i = 0; i < 64; i++) {
    const row = Math.floor(((i % 8) + 0.5) * (ch / 8));
    const col = Math.floor((Math.floor(i / 8) + 0.5) * (rowBytes / 8));
    if (p.data[l.offset + row * l.stride + col] !== 0) return false;
  }
  return true;
}

/** YUV → RGB for a frame's colour space: rgb = m · (yuv − off), m column-major (GLSL mat3).
 *  BT.709 unless the frame says BT.601 or BT.2020; limited range unless it says full. */
export function yuvToRgb(cs: Planes["colorSpace"]): { m: number[]; off: [number, number, number] } {
  const mx = cs?.matrix;
  const [kr, kb] =
    mx === "smpte170m" || mx === "bt470bg" ? [0.299, 0.114] : mx === "bt2020-ncl" ? [0.2627, 0.0593] : [0.2126, 0.0722];
  const kg = 1 - kr - kb;
  const full = cs?.fullRange === true;
  const ys = full ? 1 : 255 / 219;
  const cs_ = full ? 1 : 255 / 224;
  const yo = full ? 0 : 16 / 255;
  const rv = 2 * (1 - kr) * cs_;
  const bu = 2 * (1 - kb) * cs_;
  const gu = ((-2 * kb * (1 - kb)) / kg) * cs_;
  const gv = ((-2 * kr * (1 - kr)) / kg) * cs_;
  // Columns: what Y, U and V each add to R, G, B.
  return { m: [ys, ys, ys, 0, gu, bu, rv, gv, 0], off: [yo, 128 / 255, 128 / 255] };
}

const VS = `#version 300 es
in vec2 p;
out vec2 uv;
uniform vec4 src; // x, y, w, h of the frame shown, in 0-1
void main() {
  uv = src.xy + (p * 0.5 + 0.5) * src.zw;
  uv.y = src.y + src.w - (uv.y - src.y); // frames are top-down
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/** The colour pass: the frame (RGB, or YUV planes converted here) with brightness, contrast and
 *  saturation. `src` is how the pixel is read. */
const fsColour = (decl: string, src: string, head = "precision mediump float;") => `#version 300 es
${head}
in vec2 uv;
out vec4 o;
${decl}
uniform float bright; // -0.5-0.5
uniform float contr;  // 0.5-1.5
uniform float satur;  // 0-2
void main() {
  vec3 c = ${src};
  c = (c - 0.5) * contr + 0.5 + bright;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, satur);
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

const FS = fsColour("uniform sampler2D t;", "texture(t, uv).rgb");

const YUV_DECL = `uniform sampler2D t;  // Y
uniform sampler2D t1; // UV (NV12) or U (I420)
uniform sampler2D t2; // V (I420)
uniform mat3 yuvM;
uniform vec3 yuvOff;`;

/** NV12: Y, then U and V interleaved in one half-size plane. */
const FS_NV12 = fsColour(YUV_DECL, "yuvM * (vec3(texture(t, uv).r, texture(t1, uv).rg) - yuvOff)");
/** I420: Y, U and V each in a plane. */
const FS_I420 = fsColour(YUV_DECL, "yuvM * (vec3(texture(t, uv).r, texture(t1, uv).r, texture(t2, uv).r) - yuvOff)");

/** A full-screen triangle strip in pixel space. The textures between the passes have the picture's
 *  top row first (a network was made with pictures that way up); only what is drawn onto the
 *  canvas, whose rows count from the bottom, turns them. */
const VS_PX = `#version 300 es
in vec2 p;
out vec2 uv; // for the network's passes
void main() {
  uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/** FSR 1 EASU (edge-adaptive spatial upsampling), ported from ffx_fsr1.h FsrEasuF: a 12-tap
 *  Lanczos-like filter steered along the local edge, clamped to its 2×2 neighbourhood. */
const FS_EASU = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D t;
uniform vec2 scale; // input size / output size
uniform ivec2 maxp; // input size - 1

vec3 at(ivec2 q) { return texelFetch(t, clamp(q, ivec2(0), maxp), 0).rgb; }
float luma(vec3 c) { return c.b * 0.5 + (c.r * 0.5 + c.g); }

void set(inout vec2 dir, inout float len, float w, float lA, float lB, float lC, float lD, float lE) {
  float dc = lD - lC;
  float cb = lC - lB;
  float lenX = max(abs(dc), abs(cb));
  lenX = lenX > 0.0 ? 1.0 / lenX : 0.0;
  float dirX = lD - lB;
  dir.x += dirX * w;
  lenX = clamp(abs(dirX) * lenX, 0.0, 1.0);
  lenX *= lenX;
  len += lenX * w;
  float ec = lE - lC;
  float ca = lC - lA;
  float lenY = max(abs(ec), abs(ca));
  lenY = lenY > 0.0 ? 1.0 / lenY : 0.0;
  float dirY = lE - lA;
  dir.y += dirY * w;
  lenY = clamp(abs(dirY) * lenY, 0.0, 1.0);
  lenY *= lenY;
  len += lenY * w;
}

void tap(inout vec3 aC, inout float aW, vec2 off, vec2 dir, vec2 len2, float lob, float clp, vec3 c) {
  vec2 v = vec2(off.x * dir.x + off.y * dir.y, off.x * (-dir.y) + off.y * dir.x) * len2;
  float d2 = min(v.x * v.x + v.y * v.y, clp);
  float wB = 2.0 / 5.0 * d2 - 1.0;
  float wA = lob * d2 - 1.0;
  wB *= wB;
  wA *= wA;
  wB = 25.0 / 16.0 * wB - (25.0 / 16.0 - 1.0);
  float w = wB * wA;
  aC += c * w;
  aW += w;
}

void main() {
  vec2 pp = gl_FragCoord.xy * scale - 0.5;
  vec2 fp = floor(pp);
  pp -= fp;
  ivec2 f0 = ivec2(fp);
  //    b c
  //  e f g h
  //  i j k l
  //    n o
  vec3 b = at(f0 + ivec2(0, -1)), c = at(f0 + ivec2(1, -1));
  vec3 e = at(f0 + ivec2(-1, 0)), f = at(f0), g = at(f0 + ivec2(1, 0)), h = at(f0 + ivec2(2, 0));
  vec3 i = at(f0 + ivec2(-1, 1)), j = at(f0 + ivec2(0, 1)), k = at(f0 + ivec2(1, 1)), l = at(f0 + ivec2(2, 1));
  vec3 n = at(f0 + ivec2(0, 2)), oo = at(f0 + ivec2(1, 2));
  float bL = luma(b), cL = luma(c), eL = luma(e), fL = luma(f), gL = luma(g), hL = luma(h);
  float iL = luma(i), jL = luma(j), kL = luma(k), lL = luma(l), nL = luma(n), oL = luma(oo);

  vec2 dir = vec2(0.0);
  float len = 0.0;
  set(dir, len, (1.0 - pp.x) * (1.0 - pp.y), bL, eL, fL, gL, jL);
  set(dir, len, pp.x * (1.0 - pp.y), cL, fL, gL, hL, kL);
  set(dir, len, (1.0 - pp.x) * pp.y, fL, iL, jL, kL, nL);
  set(dir, len, pp.x * pp.y, gL, jL, kL, lL, oL);

  vec2 dir2 = dir * dir;
  float dirR = dir2.x + dir2.y;
  bool zro = dirR < 1.0 / 32768.0;
  dirR = zro ? 1.0 : inversesqrt(dirR);
  dir.x = zro ? 1.0 : dir.x;
  dir *= dirR;
  len = len * 0.5;
  len *= len;
  float stretch = (dir.x * dir.x + dir.y * dir.y) / max(abs(dir.x), abs(dir.y));
  vec2 len2 = vec2(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
  float lob = 0.5 + ((1.0 / 4.0 - 0.04) - 0.5) * len;
  float clp = 1.0 / lob;

  vec3 aC = vec3(0.0);
  float aW = 0.0;
  tap(aC, aW, vec2(0.0, -1.0) - pp, dir, len2, lob, clp, b);
  tap(aC, aW, vec2(1.0, -1.0) - pp, dir, len2, lob, clp, c);
  tap(aC, aW, vec2(-1.0, 1.0) - pp, dir, len2, lob, clp, i);
  tap(aC, aW, vec2(0.0, 1.0) - pp, dir, len2, lob, clp, j);
  tap(aC, aW, vec2(0.0, 0.0) - pp, dir, len2, lob, clp, f);
  tap(aC, aW, vec2(-1.0, 0.0) - pp, dir, len2, lob, clp, e);
  tap(aC, aW, vec2(1.0, 1.0) - pp, dir, len2, lob, clp, k);
  tap(aC, aW, vec2(2.0, 1.0) - pp, dir, len2, lob, clp, l);
  tap(aC, aW, vec2(2.0, 0.0) - pp, dir, len2, lob, clp, h);
  tap(aC, aW, vec2(1.0, 0.0) - pp, dir, len2, lob, clp, g);
  tap(aC, aW, vec2(1.0, 2.0) - pp, dir, len2, lob, clp, oo);
  tap(aC, aW, vec2(0.0, 2.0) - pp, dir, len2, lob, clp, n);

  vec3 mn = min(min(f, g), min(j, k));
  vec3 mx = max(max(f, g), max(j, k));
  o = vec4(clamp(aC / aW, mn, mx), 1.0);
}`;

/** Half a step of still noise where a value lies between two of the screen's 256 shades, so that a
 *  soft slope kept in finer shades does not get steps again on the canvas. What already is one of
 *  the 256 stays exactly that. */
const DITHER = `
vec3 dither(vec3 c) {
  vec3 v = c * 255.0;
  vec3 near = floor(v + 0.5);
  float n = fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
  return mix(floor(v + n), near, step(abs(v - near), vec3(0.15))) / 255.0;
}`;

/** Debanding, with the colour tools after it (they would make the steps larger). A video has few
 *  shades for the dark: a soft night sky comes in wide, flat steps. Each step is flat close by, and
 *  one or two shades from the next one farther off. Only there a point becomes the middle of points
 *  around it, up to 24 away. Film grain and text differ close by, edges differ by more: they stay
 *  as they are. */
const FS_DEBAND = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D t;
uniform ivec2 maxp;
uniform vec3 tone; // brightness, contrast, saturation, as in the colour pass
uniform float onCanvas; // 1: the last pass
${DITHER}
vec3 at(ivec2 q) { return texelFetch(t, clamp(q, ivec2(0), maxp), 0).rgb; }
float most(vec3 c) { return max(c.r, max(c.g, c.b)); }
float chance(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  if (onCanvas > 0.5) q.y = maxp.y - q.y;
  vec3 c = at(q);
  // How much differs close by: grain, text, any drawing.
  vec3 lo = c, hi = c;
  for (int i = 0; i < 8; i++) {
    ivec2 d = ivec2(i < 3 ? i - 1 : i < 5 ? (i - 3) * 2 - 1 : i - 6, i < 3 ? -1 : i < 5 ? 0 : 1) * 2;
    vec3 n = at(q + d);
    lo = min(lo, n);
    hi = max(hi, n);
  }
  float flat_ = 1.0 - smoothstep(2.2 / 255.0, 3.6 / 255.0, most(hi - lo));
  // All of it in the dark, less and less toward the light, where the steps do not show.
  flat_ *= 1.0 - smoothstep(0.35, 0.75, most(c));
  if (flat_ > 0.0) {
    vec3 was = c;
    float turn = 6.2831853 * chance(floor(gl_FragCoord.xy));
    for (int n = 1; n <= 3; n++) {
      float far = float(n) * 8.0 * (0.4 + 0.6 * chance(floor(gl_FragCoord.yx) + float(n) * 17.0));
      ivec2 d = ivec2(round(far * vec2(cos(turn), sin(turn))));
      ivec2 e = ivec2(-d.y, d.x);
      vec3 p0 = at(q + d), p1 = at(q - d), p2 = at(q + e), p3 = at(q - e);
      // All four within a step or two of it, or something begins there.
      float off = max(max(most(abs(p0 - was)), most(abs(p1 - was))), max(most(abs(p2 - was)), most(abs(p3 - was))));
      c = mix((p0 + p1 + p2 + p3 + c) * 0.2, c, smoothstep(2.6 / 255.0, 5.0 / 255.0, off));
      turn += 2.4;
    }
    c = mix(was, c, flat_);
  }
  c = (c - 0.5) * tone.y + 0.5 + tone.x;
  c = clamp(mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, tone.z), 0.0, 1.0);
  o = vec4(onCanvas > 0.5 ? dither(c) : c, 1.0);
}`;

/** FSR 1 RCAS (robust contrast-adaptive sharpening), ported from ffx_fsr1.h FsrRcasF with its
 *  noise damping (compressed video): sharpens as far as it can without clipping. */
const FS_RCAS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D t;
uniform ivec2 maxp;
uniform float sharp; // exp2(-stops)
uniform float fine; // 1: what comes in has more than 256 shades
${DITHER}

vec3 at(ivec2 q) { return texelFetch(t, clamp(q, ivec2(0), maxp), 0).rgb; }
float luma(vec3 c) { return c.b * 0.5 + (c.r * 0.5 + c.g); }

void main() {
  // Onto the canvas: its rows count from the bottom.
  ivec2 q = ivec2(int(gl_FragCoord.x), maxp.y - int(gl_FragCoord.y));
  //   b
  // d e f
  //   h
  vec3 b = at(q + ivec2(0, -1)), d = at(q + ivec2(-1, 0)), e = at(q);
  vec3 f = at(q + ivec2(1, 0)), h = at(q + ivec2(0, 1));
  float bL = luma(b), dL = luma(d), eL = luma(e), fL = luma(f), hL = luma(h);
  float nz = 0.25 * (bL + dL + fL + hL) - eL;
  float range = max(max(max(bL, dL), max(eL, fL)), hL) - min(min(min(bL, dL), min(eL, fL)), hL);
  nz = range > 0.0 ? clamp(abs(nz) / range, 0.0, 1.0) : 0.0;
  nz = -0.5 * nz + 1.0;
  vec3 mn4 = min(min(b, d), min(f, h));
  vec3 mx4 = max(max(b, d), max(f, h));
  vec3 hitMin = mn4 / max(4.0 * mx4, vec3(1.0 / 32768.0));
  vec3 hitMax = (1.0 - mx4) / min(4.0 * mn4 - 4.0, vec3(-1.0 / 32768.0));
  vec3 lobeRGB = max(-hitMin, hitMax);
  float lobe = max(-(0.25 - 1.0 / 16.0), min(max(max(lobeRGB.r, lobeRGB.g), lobeRGB.b), 0.0)) * sharp;
  lobe *= nz;
  float rcpL = 1.0 / (4.0 * lobe + 1.0);
  vec3 c = clamp((lobe * (b + d + f + h) + e) * rcpL, 0.0, 1.0);
  o = vec4(fine > 0.5 ? dither(c) : c, 1.0);
}`;

/** Smaller by less than half: what a network made too large, to the screen's size. */
const FS_DOWN = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D t;
uniform vec2 size; // of the output
void main() {
  vec2 q = gl_FragCoord.xy, a = vec2(0.25), b = vec2(0.25, -0.25);
  vec3 c = texture(t, (q + a) / size).rgb + texture(t, (q - a) / size).rgb + texture(t, (q + b) / size).rgb + texture(t, (q - b) / size).rgb;
  o = vec4(c * 0.25, 1.0);
}`;

/** The same passes for a picture the Android device decodes itself (lib/androidVideoTools.ts): its app
 *  draws them, with the decoder's picture as an external texture. `st` is where that lies in the
 *  texture, its bottom row first. */
export const DEVICE_SHADERS = {
  vs_video: `#version 300 es
in vec2 p;
out highp vec2 uv;
uniform vec4 src;
uniform mat4 st;
void main() {
  uv = src.xy + (p * 0.5 + 0.5) * src.zw;
  uv.y = src.y + src.w - (uv.y - src.y);
  uv = (st * vec4(uv.x, 1.0 - uv.y, 0.0, 1.0)).xy;
  gl_Position = vec4(p, 0.0, 1.0);
}`,
  vs: VS_PX,
  fs_colour: fsColour(
    "uniform samplerExternalOES t;",
    "texture(t, uv).rgb",
    "#extension GL_OES_EGL_image_external_essl3 : require\nprecision highp float;\nprecision highp samplerExternalOES;",
  ),
  fs_deband: FS_DEBAND,
  fs_rcas: FS_RCAS,
  fs_copy: `#version 300 es
precision highp float;
in vec2 uv;
out vec4 o;
uniform sampler2D t;
void main() { o = vec4(texture(t, uv).rgb, 1.0); }`,
};

function isPlanes(f: TexImageSource | Planes): f is Planes {
  return (f as Planes).data instanceof Uint8Array && Array.isArray((f as Planes).layout);
}

/** What a texture between the passes holds: 256 shades, 1024 (the same memory), or the numbers of a
 *  network, below 0 and above 1 too. */
type Shades = "8" | "10" | "float";

/** A texture to render into and read back from, at a size. */
interface Target {
  shades: Shades;
  tex: WebGLTexture;
  fb: WebGLFramebuffer;
  w: number;
  h: number;
}

/** The frame drawer: draws each frame through the shaders straight onto the stream's canvas.
 *  Throws when the canvas gives no WebGL 2 (or a shader does not build). */
export class PicturePass {
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private tex: WebGLTexture;
  private u: Record<string, WebGLUniformLocation | null> = {};
  /** The passes after the colour pass (deband, EASU, RCAS), made when first used. */
  private passes = new Map<string, { prog: WebGLProgram; u: (name: string) => WebGLUniformLocation | null }>();
  /** The colour pass for YUV planes (NV12 or I420), made when first used, and the planes'
   *  textures (Y, then UV or U and V) with the size each holds. */
  private yuv: Partial<Record<PlaneFormat, { prog: WebGLProgram; u: Record<string, WebGLUniformLocation | null> }>> = {};
  private planeTex: Array<{ tex: WebGLTexture; w: number; h: number; fmt: number }> = [];
  /** The textures between the passes, by the name of the pass that writes them. */
  private targets = new Map<string, Target>();

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    // preserveDrawingBuffer: a screenshot (toBlob) and a clip (captureStream) read the canvas
    // at any time, not only right after a frame is drawn.
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error("no WebGL 2");
    this.gl = gl;
    this.prog = this.program(VS, FS);
    gl.useProgram(this.prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    for (const n of ["src", "bright", "contr", "satur", "t"]) this.u[n] = gl.getUniformLocation(this.prog, n);
  }

  /** The context went away (webglcontextlost): nothing can be drawn until a new pass is made. */
  get lost(): boolean {
    return this.gl.isContextLost();
  }

  /** A linked program; the corner positions are attribute 0 in every one. */
  private program(vs: string, fs: string): WebGLProgram {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(prog, 0, "p");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "program");
    return prog;
  }

  /** The texture `name`, sized `w`×`h`, bound for drawing into. */
  private drawInto(name: string, w: number, h: number, shades: Shades = "8"): Target {
    const gl = this.gl;
    let t = this.targets.get(name);
    if (!t) {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      t = { tex, fb: gl.createFramebuffer()!, w: 0, h: 0, shades };
      this.targets.set(name, t);
    }
    if (t.w !== w || t.h !== h || t.shades !== shades) {
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      if (shades === "float") gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else if (shades === "10") gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB10_A2, w, h, 0, gl.RGBA, gl.UNSIGNED_INT_2_10_10_10_REV, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
      t.w = w;
      t.h = h;
      t.shades = shades;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.viewport(0, 0, w, h);
    return t;
  }

  /** Draw onto the canvas itself. */
  private drawToCanvas(w: number, h: number): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    this.gl.viewport(0, 0, w, h);
  }

  /** One of the passes between textures, in use and reading `from`. */
  private use(name: string, fs: string, from: Target): (uniform: string) => WebGLUniformLocation | null {
    const gl = this.gl;
    let p = this.passes.get(name);
    if (!p) {
      const prog = this.program(VS_PX, fs);
      const at = new Map<string, WebGLUniformLocation | null>();
      p = {
        prog,
        u: (n) => {
          if (!at.has(n)) at.set(n, gl.getUniformLocation(prog, n));
          return at.get(n)!;
        },
      };
      this.passes.set(name, p);
    }
    gl.useProgram(p.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, from.tex);
    gl.uniform1i(p.u("t"), 0);
    gl.uniform2i(p.u("maxp"), from.w - 1, from.h - 1);
    return p.u;
  }

  private yuvProgram(format: PlaneFormat): { prog: WebGLProgram; u: Record<string, WebGLUniformLocation | null> } {
    let y = this.yuv[format];
    if (!y) {
      const gl = this.gl;
      const prog = this.program(VS, format === "NV12" ? FS_NV12 : FS_I420);
      const u: Record<string, WebGLUniformLocation | null> = {};
      for (const n of ["src", "bright", "contr", "satur", "t", "t1", "t2", "yuvM", "yuvOff"]) u[n] = gl.getUniformLocation(prog, n);
      y = this.yuv[format] = { prog, u };
    }
    return y;
  }

  /** Upload the planes to texture units 0.., each its own size (R8, or RG8 for NV12's UV). */
  private uploadPlanes(f: Planes): void {
    const gl = this.gl;
    const cw = Math.ceil(f.w / 2);
    const ch = Math.ceil(f.h / 2);
    const planes =
      f.format === "NV12"
        ? [
            { w: f.w, h: f.h, fmt: gl.RED, ifmt: gl.R8, px: 1 },
            { w: cw, h: ch, fmt: gl.RG, ifmt: gl.RG8, px: 2 },
          ]
        : [
            { w: f.w, h: f.h, fmt: gl.RED, ifmt: gl.R8, px: 1 },
            { w: cw, h: ch, fmt: gl.RED, ifmt: gl.R8, px: 1 },
            { w: cw, h: ch, fmt: gl.RED, ifmt: gl.R8, px: 1 },
          ];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    planes.forEach((pl, i) => {
      const t = this.planeTex[i];
      gl.activeTexture(gl.TEXTURE0 + i);
      if (!t || t.w !== pl.w || t.h !== pl.h || t.fmt !== pl.ifmt) {
        // Fixed-size storage (texStorage2D): a new size is a new texture.
        if (t) gl.deleteTexture(t.tex);
        const tex = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texStorage2D(gl.TEXTURE_2D, 1, pl.ifmt, pl.w, pl.h);
        this.planeTex[i] = { tex, w: pl.w, h: pl.h, fmt: pl.ifmt };
      } else gl.bindTexture(gl.TEXTURE_2D, t.tex);
      const l = f.layout[i];
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, l.stride / pl.px);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, pl.w, pl.h, pl.fmt, gl.UNSIGNED_BYTE, f.data, l.offset);
    });
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Draw `frame` (w×h) with `p` onto the canvas, which is sized to the result (returned).
   *  `to`: the size to upscale to (upscaleSize), or null for the picture's own size.
   *  `compare`: left of this part of the width (0-1) the picture stays as it came. */
  render(
    frame: TexImageSource | Planes,
    w: number,
    h: number,
    p: PictureTools,
    to: { w: number; h: number } | null = null,
    compare: number | null = null,
  ): { w: number; h: number } {
    const crop = cropRect(w, h, p.crop219);
    const out = this.fit(w, crop.h, p, to);
    const src = srcRect(frame, h, crop);
    // Smart on a screen no larger than the picture has nothing to do.
    const idle = p.enhance === "smart" && p.sharpen === 0 && !(to && upscales(p));
    const from = this.source(frame, w, crop.h, src, p, sharpens(p) && !idle ? "deband" : null);
    if (from) this.present(from, out, p);
    if (compare !== null) this.asItCame(frame, src, out, compare);
    return out;
  }

  /** The canvas at the size the picture gets with these tools. */
  private fit(w: number, h: number, p: PictureTools, to: { w: number; h: number } | null): { w: number; h: number } {
    const out = to && upscales(p) ? to : { w, h };
    if (this.canvas.width !== out.w || this.canvas.height !== out.h) {
      this.canvas.width = out.w;
      this.canvas.height = out.h;
    }
    return out;
  }

  /** The picture at its own size with its colours, and debanded: into a texture (`into`: the name of
   *  the one that debanding writes), or onto the canvas when nothing comes after it (null). */
  private source(
    frame: TexImageSource | Planes,
    w: number,
    h: number,
    src: [number, number, number, number],
    p: PictureTools,
    into: string | null,
  ): Target | null {
    const gl = this.gl;
    const deband = debands(p);
    let from: Target | null = null;
    if (into && !deband) from = this.drawInto(into === "deband" ? "colour" : into, w, h);
    else if (deband) from = this.drawInto("colour", w, h);
    else this.drawToCanvas(w, h);
    const u = this.input(frame);
    // Into a texture: the top row first.
    if (from) gl.uniform4f(u.src, src[0], src[1] + src[3], src[2], -src[3]);
    else gl.uniform4f(u.src, src[0], src[1], src[2], src[3]);
    this.colours(u, deband ? null : p);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (from && deband) {
      const to = into ? this.drawInto(into, w, h, "10") : null;
      if (!to) this.drawToCanvas(w, h);
      const at = this.use("deband", FS_DEBAND, from);
      gl.uniform3f(at("tone"), p.brightness / 100, 1 + p.contrast / 100, 1 + p.saturation / 50);
      gl.uniform1f(at("onCanvas"), to ? 0 : 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      from = to;
    }
    return from;
  }

  /** A picture in a texture, enlarged to the canvas's size and sharpened onto it. */
  private present(from: Target, out: { w: number; h: number }, p: PictureTools): void {
    const gl = this.gl;
    this.drewNet = false;
    if (p.enhance === "smart") from = this.enlarge(from, out);
    if (from.w < out.w || from.h < out.h) {
      // EASU: to the screen's size.
      const to = this.drawInto("easu", out.w, out.h, from.shades);
      const at = this.use("easu", FS_EASU, from);
      gl.uniform2f(at("scale"), from.w / out.w, from.h / out.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      from = to;
    } else if (from.w > out.w || from.h > out.h) {
      const to = this.drawInto("down", out.w, out.h, from.shades);
      const at = this.use("down", FS_DOWN, from);
      gl.uniform2f(at("size"), out.w, out.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      from = to;
    }
    // RCAS: sharpened onto the canvas (or only drawn there, when no sharpening is on).
    this.drawToCanvas(out.w, out.h);
    const at = this.use("rcas", FS_RCAS, from);
    // After a network only what was asked for: it is sharp already.
    gl.uniform1f(at("sharp"), !sharpens(p) || (this.drewNet && p.sharpen === 0) ? 0 : Math.pow(2, -rcasStops(p.sharpen)));
    gl.uniform1f(at("fine"), from.shades === "8" ? 0 : 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Whether this chip can draw into the textures the network needs. Asked
   *  once, with the first picture: turning it on can take a browser a tenth of a second. */
  get canFloat(): boolean {
    return (this.floats ??= !!this.gl.getExtension("EXT_color_buffer_float") || !!this.gl.getExtension("EXT_color_buffer_half_float"));
  }
  private floats: boolean | null = null;

  private net: {
    of: Network;
    /** Its programs, in the order of its passes; built a little at a time (netReady). */
    progs: Array<{ prog: WebGLProgram; fs: WebGLShader; at: Array<WebGLUniformLocation | null> }>;
    state: "building" | "ready" | "failed";
  } | null = null;

  /** The network Smart draws with, or null to give back what it took. */
  setNetwork(net: Network | null): void {
    if ((this.net?.of ?? null) === net) return;
    if (this.net && !this.lost) {
      for (const p of this.net.progs) this.gl.deleteProgram(p.prog);
      for (const [name, t] of this.targets) {
        if (!name.startsWith("net:")) continue;
        this.gl.deleteTexture(t.tex);
        this.gl.deleteFramebuffer(t.fb);
        this.targets.delete(name);
      }
      for (const fb of this.groups.values()) this.gl.deleteFramebuffer(fb.fb);
      this.groups.clear();
    }
    this.net = net && { of: net, progs: [], state: "building" };
    this.parallel = this.gl.getExtension("KHR_parallel_shader_compile") as { COMPLETION_STATUS_KHR: number } | null;
  }
  private parallel: { COMPLETION_STATUS_KHR: number } | null = null;
  /** Framebuffers of passes that write several textures at once. */
  private groups = new Map<string, { fb: WebGLFramebuffer; w: number; h: number }>();

  /** Whether the network can draw; "building" while its shaders are made, which happens beside the
   *  pictures: nothing waits for it. */
  get netState(): "none" | "building" | "ready" | "failed" {
    return this.net?.state ?? "none";
  }

  /** A step of building the network's programs: one for each picture, so that no picture waits for
   *  more than that, and out of the way where the browser can. */
  private netReady(): boolean {
    const net = this.net;
    if (!net) return false;
    if (net.state !== "building") return net.state === "ready";
    const gl = this.gl;
    try {
      if (!this.canFloat) throw new Error("no float textures to draw into");
      const passes = net.of.passes;
      if (net.progs.length < passes.length) {
        const shader = (type: number, src: string) => {
          const s = gl.createShader(type)!;
          gl.shaderSource(s, src);
          gl.compileShader(s);
          return s;
        };
        const prog = gl.createProgram()!;
        const fs = shader(gl.FRAGMENT_SHADER, passes[net.progs.length].fs);
        gl.attachShader(prog, shader(gl.VERTEX_SHADER, VS_PX));
        gl.attachShader(prog, fs);
        gl.bindAttribLocation(prog, 0, "p");
        gl.linkProgram(prog);
        net.progs.push({ prog, fs, at: [] });
        if (!this.parallel) gl.getProgramParameter(prog, gl.LINK_STATUS); // built now, not all at the end
      }
      if (net.progs.length < passes.length) return false;
      const { parallel } = this;
      if (parallel && !net.progs.every((p) => gl.getProgramParameter(p.prog, parallel.COMPLETION_STATUS_KHR))) return false;
      net.progs.forEach((p, i) => {
        if (!gl.getProgramParameter(p.prog, gl.LINK_STATUS))
          throw new Error(`pass ${i}: ${gl.getShaderInfoLog(p.fs) || gl.getProgramInfoLog(p.prog) || "does not link"}`);
        gl.deleteShader(p.fs);
        p.at = passes[i].reads.map((n) => gl.getUniformLocation(p.prog, `${n}_raw`));
      });
      net.state = "ready";
    } catch (e) {
      if (this.lost) return false;
      net.state = "failed";
      this.netError = String(e);
    }
    return net.state === "ready";
  }
  /** Before the first picture: build what these tools draw with, a step for each call, and draw a
   *  small black picture through all of it once (a driver may build a shader only then). True when
   *  there is nothing left to do. A stream takes seconds to start; the shaders half a second. */
  warm(p: PictureTools): boolean {
    if (this.lost) return false;
    if (upscales(p) && p.enhance === "smart" && this.net?.state !== "failed" && !this.netReady()) return false;
    const black = new ImageData(64, 36);
    const to = { w: 128, h: 72 };
    this.render(black, 64, 36, p, to);
    return true;
  }

  /** Why the network cannot be used here. */
  netError = "";

  /** The picture made larger by the network, twice as large each time, until the screen's size is
   *  reached or nearly so. As it is while the network is not ready. */
  private enlarge(from: Target, out: { w: number; h: number }): Target {
    const longest = (this.longest ||= this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number);
    for (let turn = 0; turn < 2 && Math.max(out.w / from.w, out.h / from.h) > 1.15; turn++) {
      if (Math.max(from.w, from.h) * 2 > longest || !this.netReady()) break;
      from = this.double(from, turn);
      this.drewNet = true;
    }
    return from;
  }
  private longest = 0;
  /** The last picture was made larger by the network. */
  drewNet = false;

  private double(main: Target, turn: number): Target {
    const gl = this.gl;
    const { of, progs } = this.net!;
    const made = new Map<string, Target>([["MAIN", main]]);
    of.passes.forEach((pass, i) => {
      const w = main.w * pass.by;
      const h = main.h * pass.by;
      const last = pass.writes[0] === "MAIN";
      const to =
        pass.writes.length === 1
          ? [this.drawInto(`net:${turn}:${pass.writes[0]}`, w, h, last ? "10" : "float")]
          : this.drawIntoAll(pass.writes.map((n) => `net:${turn}:${n}`), w, h);
      gl.useProgram(progs[i].prog);
      pass.reads.forEach((n, unit) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, made.get(n)!.tex);
        gl.uniform1i(progs[i].at[unit], unit);
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      pass.writes.forEach((n, k) => made.set(n, to[k]));
    });
    gl.activeTexture(gl.TEXTURE0);
    return made.get("MAIN")!;
  }

  /** Several textures of a network, bound for drawing into all at once. */
  private drawIntoAll(names: string[], w: number, h: number): Target[] {
    const gl = this.gl;
    const all = names.map((n) => this.drawInto(n, w, h, "float"));
    const key = names.join();
    let g = this.groups.get(key);
    if (!g) this.groups.set(key, (g = { fb: gl.createFramebuffer()!, w: 0, h: 0 }));
    gl.bindFramebuffer(gl.FRAMEBUFFER, g.fb);
    if (g.w !== w || g.h !== h) {
      all.forEach((t, k) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, t.tex, 0));
      gl.drawBuffers(all.map((_, k) => gl.COLOR_ATTACHMENT0 + k));
      g.w = w;
      g.h = h;
    }
    gl.viewport(0, 0, w, h);
    return all;
  }

  /** The chip's own clock, where the browser has it. */
  private clock: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null | undefined;
  /** The query that is running, from `begin` to `watch`. */
  private query: WebGLQuery | null = null;

  /** Time the chip for what is drawn from here on, until `watch`. */
  begin(): void {
    const gl = this.gl;
    if (this.clock === undefined) this.clock = gl.getExtension("EXT_disjoint_timer_query_webgl2") as PicturePass["clock"];
    if (!this.clock || this.query) return;
    this.query = gl.createQuery();
    if (this.query) gl.beginQuery(this.clock.TIME_ELAPSED_EXT, this.query);
  }

  /** How long the chip took, by its own clock: null when it cannot say. */
  private read(query: WebGLQuery): number | null {
    const gl = this.gl;
    const ready = gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) as boolean;
    const broken = !!this.clock && (gl.getParameter(this.clock.GPU_DISJOINT_EXT) as boolean);
    const ms = ready && !broken ? (gl.getQueryParameter(query, gl.QUERY_RESULT) as number) / 1e6 : null;
    gl.deleteQuery(query);
    return ms;
  }

  /** This graphics chip's name, as far as the browser tells it. */
  get chip(): string {
    const gl = this.gl;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  }

  /** The graphics chip's work for the last picture, while it is not done. */
  private running: { sync: WebGLSync; query: WebGLQuery | null; from: number; seen: number; then: (ms: number | null) => void } | null = null;

  /** Whether the chip still works on the last picture that was watched. */
  get busy(): boolean {
    return !!this.running && !this.done();
  }

  /** Watch the picture just drawn (its drawing began at `from`, with `begin`). When the chip is done
   *  with it, `then` gets the milliseconds it took: by the chip's own clock, else from `from` to when
   *  the end was seen; null when that cannot be told (this page was held up). Never waits. */
  watch(from: number, then: (ms: number | null) => void): void {
    const gl = this.gl;
    if (this.running) this.finish(null);
    const query = this.query;
    this.query = null;
    if (query && this.clock) gl.endQuery(this.clock.TIME_ELAPSED_EXT);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) {
      if (query) gl.deleteQuery(query);
      return then(null);
    }
    gl.flush();
    this.running = { sync, query, from, seen: performance.now(), then };
    const look = () => {
      if (this.running?.sync !== sync || this.done()) return;
      // Never waits for ever on a chip that does not answer.
      if (performance.now() - from > 1000) return this.finish(1000);
      setTimeout(look, 1);
    };
    setTimeout(look, 0);
  }

  private done(): boolean {
    const run = this.running;
    if (!run) return true;
    const gl = this.gl;
    if (gl.isContextLost()) {
      this.finish(null);
      return true;
    }
    const state = gl.clientWaitSync(run.sync, 0, 0);
    const now = performance.now();
    if (state === gl.TIMEOUT_EXPIRED) {
      run.seen = now;
      return false;
    }
    // It was done some time since it was last asked: timers of a page come 4 ms apart.
    this.finish(now - run.seen > 8 ? null : (now + run.seen) / 2 - run.from);
    return true;
  }

  private finish(ms: number | null): void {
    const run = this.running;
    this.running = null;
    if (!run) return;
    this.gl.deleteSync(run.sync);
    if (run.query) ms = this.read(run.query);
    // Not from inside a draw that only asked whether the chip is busy.
    queueMicrotask(() => run.then(ms));
  }

  /** The colour pass's program in use, with `frame` as its input (uploaded, unless `again`). */
  private input(frame: TexImageSource | Planes, again = false): Record<string, WebGLUniformLocation | null> {
    const gl = this.gl;
    if (!isPlanes(frame)) {
      gl.useProgram(this.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      if (!again) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.uniform1i(this.u.t, 0);
      return this.u;
    }
    const y = this.yuvProgram(frame.format);
    gl.useProgram(y.prog);
    if (again) this.planeTex.forEach((t, i) => (gl.activeTexture(gl.TEXTURE0 + i), gl.bindTexture(gl.TEXTURE_2D, t.tex)));
    else this.uploadPlanes(frame);
    gl.activeTexture(gl.TEXTURE0);
    const c = yuvToRgb(frame.colorSpace);
    gl.uniformMatrix3fv(y.u.yuvM, false, c.m);
    gl.uniform3f(y.u.yuvOff, c.off[0], c.off[1], c.off[2]);
    gl.uniform1i(y.u.t, 0);
    gl.uniform1i(y.u.t1, 1);
    gl.uniform1i(y.u.t2, 2);
    return y.u;
  }

  /** The colour tools of the colour pass; null leaves the colours as they are. */
  private colours(u: Record<string, WebGLUniformLocation | null>, p: PictureTools | null): void {
    const gl = this.gl;
    gl.uniform1f(u.bright, p ? p.brightness / 100 : 0);
    gl.uniform1f(u.contr, p ? 1 + p.contrast / 100 : 1);
    gl.uniform1f(u.satur, p ? 1 + p.saturation / 50 : 1);
  }

  /** Compare: the left part of the canvas once more, as the picture came (made larger the way the
   *  page does it), and a line beside it. */
  private asItCame(frame: TexImageSource | Planes, src: [number, number, number, number], out: { w: number; h: number }, part: number): void {
    const gl = this.gl;
    const x = Math.round(Math.min(1, Math.max(0, part)) * out.w);
    const line = Math.max(2, Math.round(out.w / 960));
    this.drawToCanvas(out.w, out.h);
    gl.enable(gl.SCISSOR_TEST);
    try {
      gl.scissor(0, 0, x, out.h);
      const u = this.input(frame, true);
      gl.uniform4f(u.src, src[0], src[1], src[2], src[3]);
      this.colours(u, null);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.scissor(Math.max(0, x - (line >> 1)), 0, line, out.h);
      gl.clearColor(1, 1, 1, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } finally {
      gl.disable(gl.SCISSOR_TEST);
    }
  }

  /** Free the GPU objects and give the context back at once (the stream ended, or the canvas
   *  is replaced): left to the canvas being collected, a context can live on, with its GPU
   *  memory, long after its stream (each stream has its own canvas). Nothing draws after this. */
  release(): void {
    this.dispose();
    try {
      if (!this.gl.isContextLost()) this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // Already gone.
    }
  }

  /** Free the GPU objects (the canvas keeps its context: it cannot take another kind). */
  dispose(): void {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    gl.deleteTexture(this.tex);
    for (const t of this.planeTex) gl.deleteTexture(t.tex);
    for (const y of Object.values(this.yuv)) if (y) gl.deleteProgram(y.prog);
    this.running = null;
    for (const p of this.net?.progs ?? []) gl.deleteProgram(p.prog);
    for (const g of this.groups.values()) gl.deleteFramebuffer(g.fb);
    for (const t of this.targets.values()) {
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fb);
    }
    gl.deleteProgram(this.prog);
    for (const p of this.passes.values()) gl.deleteProgram(p.prog);
  }
}
