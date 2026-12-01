/**
 * The page's last Remote Play sessions as this device saw them, for a bug report: which codec was
 * asked, which decoder and drawing path were chosen, every decoder failure with the config it was
 * given (codec string, coded size, hardware or software, the description's length; never frame
 * data), each fallback, and how the session ended. The engine keeps its own side (handshake
 * stages, the console's answers) and, from newer engines, these decoder events too.
 *
 * Kept in memory only, the last RP_CLIENT_SESSIONS sessions; small and bounded per session.
 */

import type { DecodeFacts } from "./softwareDecode";

/** Sessions kept. */
export const RP_CLIENT_SESSIONS = 8;
/** Decoder events kept (and logged and sent to the engine) per session. */
export const MAX_EVENTS = 32;
const MAX_FALLBACKS = 16;
const MAX_TEXT = 300;

/** One decoder decision or failure. Also what the page sends the engine as `{"decoder": …}`. */
export interface RpDecoderEvent {
  /** "configure", "configure_error", "decode_error", "no_config", "cannot_decode", "mse",
   *  "audio_decoder", "audio_error", … */
  event: string;
  /** "webcodecs-hw", "webcodecs-sw", "webcodecs-default", "mse", "worker", … */
  path?: string;
  codec?: string;
  coded_width?: number;
  coded_height?: number;
  /** The hardwareAcceleration asked for ("prefer-hardware", "prefer-software"), null when none. */
  hw?: string | null;
  /** The decoder description's length in bytes, null when there was none. */
  desc_len?: number | null;
  error?: string;
}

export interface RpClientSession {
  started_at: number;
  ended_at: number | null;
  /** What the page asked the console for: "h264", "h265", "h265_hdr" (or the preference before
   *  that was settled). */
  codec_asked: string | null;
  /** The decoder in use last: "webcodecs-hw", "webcodecs-sw", "webcodecs-default", "mse". */
  video_path: string | null;
  /** How the picture is drawn: "gl", "2d", "hdr". */
  draw_path: string | null;
  hdr: boolean | null;
  /** The sound's path: "worker", "page", "scheduled" (no worklet), "mse", "wasm" (the WebAssembly decoder), "none". */
  audio_path: string | null;
  frames_decoded: number | null;
  /** Video frames that reached the page (null: not counted, an older session). */
  frames_received?: number | null;
  /** Times the decoder was so far behind that the page skipped to the next keyframe, and the
   *  frames those skips cost. */
  behind_skips?: number | null;
  behind_frames?: number | null;
  /** Times the decoder was briefly behind and caught up by itself, so no skip was taken. */
  behind_avoided?: number | null;
  /** The decoded frames' pixel format ("I420", "NV12", …; "opaque": none, the frame stays on the
   *  GPU). I420 is what software decoders usually give, whatever `video_path` says. */
  frame_format?: string | null;
  /** How the last frame reached WebGL: "frame", "nv12-planes", "nv12-planes-padded", … */
  picture_input?: string | null;
  /** Times the page's main thread was held up longer than `over_ms` (its sound passes through
   *  there), the longest, and all of them together. */
  page_stalls?: { over_ms: number; count: number; longest_ms: number; total_ms: number } | null;
  /** The console's controller effects (#1009, #1013): whether the session was started in
   *  DualSense mode, what the stream brought (rumble, trigger effects, strength settings, haptics
   *  frames), what the page passed on, and, in the desktop app, what its readers did with it
   *  (`native`: opens and losses of the pad, trigger reports written, haptics frames played). */
  pad_feedback?: RpPadFeedback | null;
  /** Which decoder really ran and on which GPU, with decode time against the frame budget
   *  (#996; lib/softwareDecode.ts). */
  decode_facts?: DecodeFacts | null;
  events: (RpDecoderEvent & { t: number })[];
  fallbacks: string[];
  end_reason: string | null;
}

export interface RpPadFeedback {
  dualsense: boolean;
  rumble_received: number;
  /** Rumble passed on to the controllers (not while vibration is off or the picture is elsewhere). */
  rumble_played: number;
  triggers_received: number;
  intensity_received: number;
  haptics_received: number;
  /** Where the rumble went (#1009): written to the DualSense by the app ("hid"), played through
   *  the browser's vibration ("browser"), or nowhere ("none": no pad here can vibrate). */
  rumble_hid?: number;
  rumble_browser?: number;
  rumble_none?: number;
  /** The pads the page saw at the first rumble, and how many had a vibration actuator. */
  rumble_pads?: number;
  rumble_actuators?: number;
  native?: Record<string, number> | null;
}

export interface RpClientSessionHandle {
  set(
    fields: Partial<
      Pick<
        RpClientSession,
        | "codec_asked"
        | "video_path"
        | "draw_path"
        | "hdr"
        | "audio_path"
        | "frames_decoded"
        | "frames_received"
        | "behind_skips"
        | "behind_frames"
        | "behind_avoided"
        | "frame_format"
        | "picture_input"
        | "page_stalls"
        | "pad_feedback"
        | "decode_facts"
      >
    >,
  ): void;
  /** False once the session holds MAX_EVENTS: the event is dropped, and the caller neither logs
   *  nor sends it (a decoder failing on every frame would otherwise flood both). */
  event(ev: RpDecoderEvent): boolean;
  fallback(text: string): void;
  /** The first reason given wins; later calls only stamp nothing. */
  end(reason: string): void;
}

const ring: RpClientSession[] = [];

const cut = (s: string): string => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);

export function beginRpClientSession(codecAsked: string | null, now = Date.now()): RpClientSessionHandle {
  const s: RpClientSession = {
    started_at: now,
    ended_at: null,
    codec_asked: codecAsked,
    video_path: null,
    draw_path: null,
    hdr: null,
    audio_path: null,
    frames_decoded: null,
    events: [],
    fallbacks: [],
    end_reason: null,
  };
  ring.push(s);
  while (ring.length > RP_CLIENT_SESSIONS) ring.shift();
  return {
    set(fields) {
      Object.assign(s, fields);
    },
    event(ev) {
      if (s.events.length >= MAX_EVENTS) return false;
      const e = { ...ev, t: Date.now() };
      if (e.error !== undefined) e.error = cut(e.error);
      s.events.push(e);
      return true;
    },
    fallback(text) {
      if (s.fallbacks.length < MAX_FALLBACKS) s.fallbacks.push(cut(text));
    },
    end(reason) {
      if (s.ended_at !== null) return;
      s.ended_at = Date.now();
      s.end_reason = cut(reason);
    },
  };
}

/** The kept sessions, oldest first (copies). */
export function rpClientSessions(): RpClientSession[] {
  return ring.map((s) => ({ ...s, page_stalls: s.page_stalls ? { ...s.page_stalls } : s.page_stalls, decode_facts: s.decode_facts ? { ...s.decode_facts } : s.decode_facts, pad_feedback: s.pad_feedback ? { ...s.pad_feedback, native: s.pad_feedback.native ? { ...s.pad_feedback.native } : s.pad_feedback.native } : s.pad_feedback, events: s.events.map((e) => ({ ...e })), fallbacks: [...s.fallbacks] }));
}

/** For tests. */
export function resetRpClientSessions(): void {
  ring.length = 0;
}

/** The facts of a video decoder config worth keeping: never its description's bytes. */
export function videoConfigFacts(
  cfg: { codec: string; codedWidth?: number; codedHeight?: number; hardwareAcceleration?: string; description?: unknown },
  size?: { width: number; height: number },
): Pick<RpDecoderEvent, "codec" | "coded_width" | "coded_height" | "hw" | "desc_len"> {
  const d = cfg.description as { byteLength?: number } | undefined;
  return {
    codec: cfg.codec,
    coded_width: cfg.codedWidth ?? size?.width,
    coded_height: cfg.codedHeight ?? size?.height,
    hw: cfg.hardwareAcceleration ?? null,
    desc_len: d && typeof d.byteLength === "number" ? d.byteLength : null,
  };
}

/** "webcodecs-hw" / "-sw" / "-default" for the hardwareAcceleration a config ended up with. */
export function webcodecsPath(hw: string | null | undefined): string {
  return hw === "prefer-hardware" ? "webcodecs-hw" : hw === "prefer-software" ? "webcodecs-sw" : "webcodecs-default";
}

/** The decoder path as it turned out, not as asked: WebKitGTK accepts "prefer-hardware" and then
 *  decodes in software when GStreamer has no graphics card decoder (#996). `hardware`: whether
 *  the Linux app's GStreamer decodes this codec on the graphics card (null: not known, as
 *  everywhere but the Linux app, so the asked path stands). */
export function seenWebcodecsPath(hw: string | null | undefined, hardware: boolean | null): string {
  if (hardware === false && hw === "prefer-hardware") return "webcodecs-sw";
  if (hardware === true && hw !== "prefer-software") return "webcodecs-hw";
  return webcodecsPath(hw);
}
