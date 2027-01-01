/**
 * The page's last Remote Play sessions as this device saw them, for a bug report: which codec was
 * asked, which decoder and drawing path were chosen, every decoder failure with the config it was
 * given (codec string, coded size, hardware or software, the description's length; never frame
 * data), each fallback, and how the session ended. The engine keeps its own side (handshake
 * stages, the console's answers) and, from newer engines, these decoder events too.
 *
 * Kept in memory only, the last RP_CLIENT_SESSIONS sessions; small and bounded per session.
 */

import type { DeviceVideoFacts } from "./androidVideoTools";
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
  /** How the picture is drawn: "gl", "2d", "hdr", "device" (the Android device, behind the page). */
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
  /** The picture the Android device drew itself: with the picture tools or without, what they took,
   *  and why they were turned off (#1435; lib/androidVideoTools.ts). */
  device_video?: DeviceVideoFacts | null;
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
  /** Rumble levels made of haptics frames where the pad cannot play those (lib/dualSense.ts), by
   *  where they went, as for rumble. Absent: none were made. */
  haptics_rumble_hid?: number;
  haptics_rumble_browser?: number;
  haptics_rumble_none?: number;
  /** Light-bar colours from the console, those handed to the desktop app's writer (changes only),
   *  and the last colour (#rrggbb). */
  light_received?: number;
  light_sent?: number;
  light_last?: string;
  native?: Record<string, number> | null;
}

/** Where one session's controller effects from the PS5 went, as counts: what a bug report and the
 *  session's last log line say (#1435: from a device nobody has, this shows what arrives and is
 *  dropped). */
export interface PadFeedbackCounts {
  /** The session was started in DualSense mode. Only then does the PS5 send trigger effects and
   *  haptics; otherwise it sends plain rumble. Only the desktop app starts one, with a DualSense. */
  dualsense_mode: boolean;
  /** Rumble levels: written to a DualSense by the desktop app, played through the Gamepad API's
   *  vibration, or nowhere (no controller here takes it). `not_passed_on`: vibration is off in
   *  Settings, or the picture is not on this device. */
  rumble: { received: number; to_dualsense_hid: number; to_gamepad_api: number; to_nowhere: number; not_passed_on: number };
  /** Adaptive trigger effects: handed to the desktop app's DualSense writer, or nowhere. */
  trigger_effects: { received: number; to_dualsense_hid: number; to_nowhere: number };
  /** Haptics frames (10 ms of sound each): handed to the desktop app for the DualSense (its sound
   *  device, or rumble made of them), or nowhere. `as_rumble`: the rumble levels made of them, by
   *  where those went. */
  haptics_audio: {
    received: number;
    to_dualsense: number;
    to_nowhere: number;
    as_rumble: { to_dualsense_hid: number; to_gamepad_api: number; to_nowhere: number };
  };
  /** Light-bar colours: each new colour is handed to the desktop app's DualSense writer; where
   *  there is no such writer (a browser, a phone) they go nowhere. */
  light_bar: { received: number; to_dualsense_hid: number; to_nowhere: number; last: string | null };
  /** Times the PS5 said its own vibration and trigger-effect strength settings. */
  strength_settings: number;
  /** The controllers the page saw at the first rumble, and how many could vibrate. */
  pads_at_first_rumble: { pads: number; with_vibration: number } | null;
  /** The desktop app's own counts: what was written to the pad, and what failed. */
  desktop_counts: Record<string, number> | null;
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** `f` as counts by where each kind of effect went. `lightWriter`: the stream had the desktop
 *  app's light-bar writer. */
export function padFeedbackCounts(f: RpPadFeedback, lightWriter: boolean): PadFeedbackCounts {
  const ds = !!f.dualsense;
  const rumble = count(f.rumble_received);
  const went = count(f.rumble_hid) + count(f.rumble_browser) + count(f.rumble_none);
  const triggers = count(f.triggers_received);
  const haptics = count(f.haptics_received);
  const light = count(f.light_received);
  return {
    dualsense_mode: ds,
    rumble: {
      received: rumble,
      to_dualsense_hid: count(f.rumble_hid),
      to_gamepad_api: count(f.rumble_browser),
      to_nowhere: count(f.rumble_none),
      not_passed_on: Math.max(0, rumble - went),
    },
    trigger_effects: { received: triggers, to_dualsense_hid: ds ? triggers : 0, to_nowhere: ds ? 0 : triggers },
    haptics_audio: {
      received: haptics,
      to_dualsense: ds ? haptics : 0,
      to_nowhere: ds ? 0 : haptics,
      as_rumble: {
        to_dualsense_hid: count(f.haptics_rumble_hid),
        to_gamepad_api: count(f.haptics_rumble_browser),
        to_nowhere: count(f.haptics_rumble_none),
      },
    },
    light_bar: {
      received: light,
      to_dualsense_hid: count(f.light_sent),
      to_nowhere: lightWriter ? 0 : light,
      last: typeof f.light_last === "string" ? f.light_last : null,
    },
    strength_settings: count(f.intensity_received),
    pads_at_first_rumble:
      f.rumble_pads === undefined ? null : { pads: count(f.rumble_pads), with_vibration: count(f.rumble_actuators) },
    desktop_counts: f.native ? { ...f.native } : null,
  };
}

/** The counts in one line, for the log and report.md. */
export function padFeedbackLine(c: PadFeedbackCounts): string {
  const h = c.haptics_audio;
  const made = h.as_rumble.to_dualsense_hid + h.as_rumble.to_gamepad_api + h.as_rumble.to_nowhere;
  return [
    `DualSense mode ${c.dualsense_mode ? "on" : "off"}`,
    `rumble ${c.rumble.received} (to a DualSense ${c.rumble.to_dualsense_hid}, through the Gamepad API ${c.rumble.to_gamepad_api}, nowhere ${c.rumble.to_nowhere}, not passed on ${c.rumble.not_passed_on})`,
    `trigger effects ${c.trigger_effects.received} (to a DualSense ${c.trigger_effects.to_dualsense_hid}, nowhere ${c.trigger_effects.to_nowhere})`,
    `haptics ${h.received} (to a DualSense ${h.to_dualsense}, nowhere ${h.to_nowhere}${made ? `, ${made} rumble levels made of them` : ""})`,
    `light bar ${c.light_bar.received} (to a DualSense ${c.light_bar.to_dualsense_hid}, nowhere ${c.light_bar.to_nowhere})`,
  ].join("; ");
}

/** What a session's record takes. */
export type RpSessionFields = Partial<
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
    | "device_video"
  >
>;

export interface RpClientSessionHandle {
  set(fields: RpSessionFields): void;
  /** What the session's record reads as while it runs (its counts so far), asked only when the
   *  sessions are read: a report made mid-session has them. Forgotten when the session ends. */
  live(read: () => RpSessionFields): void;
  /** False once the session holds MAX_EVENTS: the event is dropped, and the caller neither logs
   *  nor sends it (a decoder failing on every frame would otherwise flood both). */
  event(ev: RpDecoderEvent): boolean;
  fallback(text: string): void;
  /** The first reason given wins; later calls only stamp nothing. */
  end(reason: string): void;
}

const ring: RpClientSession[] = [];
/** Each running session's `live` reader. */
const lives = new Map<RpClientSession, () => RpSessionFields>();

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
  while (ring.length > RP_CLIENT_SESSIONS) {
    const gone = ring.shift();
    if (gone) lives.delete(gone);
  }
  return {
    set(fields) {
      Object.assign(s, fields);
    },
    live(read) {
      if (s.ended_at === null) lives.set(s, read);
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
      lives.delete(s);
    },
  };
}

/** A running session with what it reads as now. */
function asNow(s: RpClientSession): RpClientSession {
  const read = lives.get(s);
  if (!read) return s;
  try {
    return { ...s, ...read() };
  } catch {
    return s;
  }
}

/** The kept sessions, oldest first (copies). */
export function rpClientSessions(): RpClientSession[] {
  return ring.map(asNow).map((s) => ({ ...s, page_stalls: s.page_stalls ? { ...s.page_stalls } : s.page_stalls, decode_facts: s.decode_facts ? { ...s.decode_facts } : s.decode_facts, pad_feedback: s.pad_feedback ? { ...s.pad_feedback, native: s.pad_feedback.native ? { ...s.pad_feedback.native } : s.pad_feedback.native } : s.pad_feedback, events: s.events.map((e) => ({ ...e })), fallbacks: [...s.fallbacks] }));
}

/** For tests. */
export function resetRpClientSessions(): void {
  ring.length = 0;
  lives.clear();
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
