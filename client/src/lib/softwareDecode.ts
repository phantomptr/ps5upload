// Whether Remote Play's picture is decoded on the processor in the Linux app (#996), and the facts
// a bug report needs to tell (which GPU, whether VA-API is usable, which GStreamer decoder won,
// decode time against the frame budget). WebKitGTK accepts "prefer-hardware" and then quietly
// decodes in software when GStreamer has no usable graphics card decoder, so the request says
// nothing: the probe (linux_va.rs), the frames' pixel format and the decode time do.

import { gstDecoderFor, type GstProbe } from "./linuxGraphics";

/** "software": the probe or the frames say the processor decodes a 1080p-or-larger picture.
 *  "slow": decoding takes longer than a frame lasts. */
export type SoftwareDecode = "software" | "slow";

/** Stats ticks (1 s each) in a row with decode p95 over the frame budget before it counts. */
export const SLOW_DECODE_TICKS = 3;

/** Pictures this tall or taller are where a processor decode starts to stutter. */
const TALL = 1080;

/** One frame's time at `fps`, ms (60 when unknown). */
export function frameBudgetMs(fps: number | null | undefined): number {
  return 1000 / (fps && fps > 0 ? fps : 60);
}

/** Whether decode p95 is over the frame budget this tick. */
export function decodeOverBudget(decodeP95: number | null | undefined, fps: number | null | undefined): boolean {
  return typeof decodeP95 === "number" && decodeP95 > frameBudgetMs(fps);
}

/** Why the picture looks decoded on the processor, or null. `hardware`: the probe's answer for this
 *  stream's codec (null: unknown, as outside the Linux app); `slowTicks`: ticks in a row over
 *  budget. */
export function softwareDecodeReason(f: {
  hardware: boolean | null;
  frameFormat: string | null;
  height: number;
  slowTicks: number;
}): SoftwareDecode | null {
  // I420 is what GStreamer's software decoders give; a graphics card's VA decoder gives NV12.
  const softwareSeen = f.hardware === false || f.frameFormat === "I420";
  if (softwareSeen && f.height >= TALL) return "software";
  if (f.slowTicks >= SLOW_DECODE_TICKS) return "slow";
  return null;
}

/** The VA plugin registered a graphics card decoder (`vah264dec`, `varenderD129h265dec`, ...):
 *  it does only when its libva opened a card whose driver decodes the codec, so VA-API works,
 *  whatever the rank. The rank says which decoder wins, not whether VA-API works: the app's own
 *  "hardware video decoding off" sets it to 0 (#996's report said "not usable" for that alone).
 *  The old VA-API plugin's `vaapi…` elements don't count. null: no probe. */
export function vaUsable(p: GstProbe | null): boolean | null {
  if (!p || p.error) return null;
  return p.va_plugin && [...p.h264, ...p.h265].some((d) => d.hw && /^va(?!api)/.test(d.name));
}

/** The cards as the bug report names them ("renderD128 amdgpu, VA radeonsi"), null when unknown. */
export function cardsLine(p: GstProbe | null): string | null {
  const nodes = p?.render_nodes;
  if (!nodes || nodes.length === 0) return null;
  return nodes.map((n) => `${n.node} ${n.driver ?? "?"}, VA ${n.va_driver ?? "?"}`).join("; ");
}

/** What the bug report's session summary keeps about the decoder (one object per session). */
export interface DecodeFacts {
  /** The WebGL renderer (the GPU and its driver), null when unknown. */
  gpu: string | null;
  va_usable: boolean | null;
  /** The decoder GStreamer picks per codec (Linux app), null when unknown. */
  gst_h264: string | null;
  gst_h265: string | null;
  /** The graphics cards from the Linux probe (WebKitGTK's WebGL hides the card's name), null when
   *  unknown. */
  cards: string | null;
  /** The app itself ranked the card's decoders out (hardware video decoding off). */
  ranked_out_by_app: boolean | null;
  /** Decode time over the last stats window, ms, and the frame budget it is compared with. */
  decode_p50: number | null;
  decode_p95: number | null;
  frame_budget_ms: number;
  /** Why the "decoding on the processor" note was shown, null when it was not. */
  software_note: SoftwareDecode | null;
}

/** The probe's side of `DecodeFacts`. */
export function probeFacts(
  p: GstProbe | null,
): Pick<DecodeFacts, "va_usable" | "gst_h264" | "gst_h265" | "cards" | "ranked_out_by_app"> {
  return {
    va_usable: vaUsable(p),
    gst_h264: gstDecoderFor(p, "avc1.640033"),
    gst_h265: gstDecoderFor(p, "hvc1.1.6.L153.B0"),
    cards: cardsLine(p),
    ranked_out_by_app: p && !p.error ? p.ranked_out_by_app === true : null,
  };
}

/** The log line for a session's decoder, said once when it is known. */
export function decodeFactsLine(f: DecodeFacts, codec: string, path: string): string {
  const v = (x: unknown) => (x === null || x === undefined ? "?" : String(x));
  return (
    `video decoding: GPU ${v(f.gpu)}; VA-API usable ${v(f.va_usable)}; ` +
    (f.cards ? `cards ${f.cards}; ` : "") +
    `GStreamer picks ${v(f.gst_h264)} for H.264, ${v(f.gst_h265)} for HEVC` +
    (f.ranked_out_by_app ? " (hardware video decoding is off in the app)" : "") +
    "; " +
    `this stream ${codec} as ${path}; frame budget ${f.frame_budget_ms.toFixed(1)} ms`
  );
}
