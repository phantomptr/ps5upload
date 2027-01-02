/**
 * What a bug report says about controllers (#1435, #1358), so that one report from a device
 * nobody on the project has (a PlayStation Portal) shows how its controls appear to an app:
 *
 *  - each controller as the page's Gamepad API shows it: its name (the browser puts the vendor and
 *    product ids in it), layout, how many axes and buttons, its vibration actuator with its type
 *    and effects, its haptic actuators, and which reader the app uses for it (the Gamepad API,
 *    the keys and sticks the Android app forwards, or the desktop app's own reader);
 *  - what this web view offers a page to reach a controller through (WebHID, WebUSB, …);
 *  - what Remote Play did with the PS5's controller effects in its last sessions, as counts:
 *    rumble, trigger effects, haptics and light-bar colours that came, and where each went;
 *  - in the desktop app, what its own controller path sees (commands/pad_report.rs);
 *  - in the Android app, its own inventory of input devices, vibrators, sound outputs and USB
 *    devices (lib/androidControllers.ts), and how it stands with a DualSense on a USB cable: asked,
 *    allowed, taken, given back, reports and errors (commands/pad_usb.rs `UsbPadState`).
 *
 * A browser lists a controller only after it was used (a button, on Android a stick), so the ones seen during
 * this run of the app are remembered (a few facts each, in memory only) for a report made after
 * playing. Nothing is collected for anything but a report the person makes.
 *
 * Never a serial number, an address or an account; every probe is bounded and never throws.
 */
import { androidControllerInventory, type AndroidInventory } from "./androidControllers";
import { invoke } from "./invokeLogged";
import { gamepadsHere, USB_PAD_INDEX, usbPadAvailable } from "./padUsb";
import { isAndroid, isLinuxDesktop, isMobile, isWindows } from "./platform";
import { padFeedbackCounts, padFeedbackLine, rpClientSessions, type PadFeedbackCounts, type RpClientSession } from "./rpClientSessions";
import { isTauriEnv } from "./tauriEnv";

/** The most controllers a report lists. */
export const MAX_PADS = 8;
const MAX_ID = 160;
/** How long the report waits for the desktop app's own view. */
const DESKTOP_WAIT_MS = 4000;

/** Who reads a controller for the app. */
export type InputPath =
  /** The page's own Gamepad API. */
  | "gamepad_api"
  /** The Android app forwards the controller's keys and sticks (step 9 of android-postinit-patch.sh). */
  | "android_forwarded_keys"
  /** The Android app has the controller on its USB cable (commands/pad_usb.rs). */
  | "android_usb"
  /** The Windows app reads a DualSense or DUALSHOCK 4 over HID (commands/pad_native.rs). */
  | "desktop_hid"
  /** The Windows app reads an Xbox-style controller with XInput (commands/pad_xinput.rs). */
  | "desktop_xinput"
  /** The Linux app reads controllers from the kernel (commands/pad_native.rs). */
  | "desktop_evdev";

export interface PadFacts {
  /** The Gamepad API's name for it; the browser puts the vendor and product ids in it. */
  id: string;
  index: number;
  connected: boolean;
  /** "standard", or "none" when the browser has no layout for it. */
  mapping: string;
  axes: number;
  buttons: number;
  /** Its vibration actuator as the browser describes it (`effects`: null where the browser does
   *  not list them); null: it has none. */
  vibration: { type: string | null; effects: string[] | null } | null;
  /** The older `hapticActuators` list; null where the browser has no such list. */
  haptic_actuators: { count: number; types: string[] } | null;
  input_path: InputPath;
  /** The app reads this one (false: the app's own reading of the same controller takes its place). */
  in_use: boolean;
  /** Listed now; false: seen earlier in this run of the app and not listed any more. */
  now: boolean;
  /** Seconds since it was last listed (0 while it is). */
  last_seen_s: number;
  /** Reading it failed part-way (a browser's object that throws). */
  error?: string;
}

/** One Remote Play session's controller effects from the PS5, and where each kind went
 *  (lib/rpClientSessions.ts `PadFeedbackCounts`). */
export interface PadFeedbackSummary extends PadFeedbackCounts {
  started_at: number;
  ended_at: number | null;
}

export interface ControllersReport {
  /** What this web view offers a page to reach a controller. */
  web_view: {
    gamepad_api: boolean;
    web_hid: boolean;
    web_usb: boolean;
    web_bluetooth: boolean;
    vibration_api: boolean;
    secure_context: boolean | null;
  };
  /** The app's own controller reader on this device, beside the Gamepad API; null: it has none. */
  app_reader: InputPath | null;
  /** Whether controllers are listed now, were only earlier in this run, or never yet. */
  seen: "now" | "earlier" | "none seen yet";
  note: string | null;
  /** The Gamepad API itself failed. */
  gamepad_api_error: string | null;
  pads: PadFacts[];
  /** Controllers left out of `pads`. */
  more: number;
  ps5_feedback: PadFeedbackSummary[];
  /** The desktop app's own controller path (commands/pad_report.rs); null elsewhere. */
  desktop_app: unknown;
  /** The Android app's inventory (lib/androidControllers.ts); null elsewhere. */
  android_app: AndroidInventory | null;
  /** The Android app and a DualSense on a USB cable (commands/pad_usb.rs); null elsewhere. */
  android_usb: unknown;
}

// Measured on Android (WebView 134, a virtual DualSense): its buttons alone did not list it, a stick did.
const NONE_YET = "A browser lists a controller only after a button is pressed or, on Android, a stick is moved while the app is in front.";

/** Not `\b`: an address after an underscore ("battery_a0:…") has no word boundary before it. Not a
 *  lookbehind either: an older Safari or macOS web view cannot parse one, and loads none of this. */
const MAC = /(^|[^0-9a-f])[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}(?![0-9a-f])/gi;
const withoutMacs = (s: string): string => s.replace(MAC, "$1<mac>");
/** Names of fields that identify a device or a person: never kept, whoever sent them. */
const IDENTIFYING = /serial|uniq|descriptor|android_?id|imei|account|mac_?addr|bt_?addr|^address$/i;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/** A name as it may be kept: an address in it removed, and not endless. */
function safeText(s: unknown): string {
  return withoutMacs(String(s ?? "")).slice(0, MAX_ID);
}

/** `v` without any field that names a device's own number or address, and with addresses taken
 *  out of its texts: the app's own answers pass through here too. Exported for tests. */
export function withoutIdentifiers(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return withoutMacs(v);
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) return v.map((x) => withoutIdentifiers(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (!IDENTIFYING.test(k)) out[k] = withoutIdentifiers(x, depth + 1);
  }
  return out;
}

/** The app's own reader on this device, as far as the page can tell. */
function appReader(): InputPath | null {
  if (!isTauriEnv()) return null;
  if (isAndroid()) return "android_forwarded_keys";
  if (isWindows()) return "desktop_hid";
  if (isLinuxDesktop()) return "desktop_evdev";
  return null;
}

function factsOf(g: Gamepad, appPath: InputPath | null, inUse: boolean): PadFacts {
  const out: PadFacts = {
    id: "?",
    index: 0,
    connected: true,
    mapping: "none",
    axes: 0,
    buttons: 0,
    vibration: null,
    haptic_actuators: null,
    input_path: "gamepad_api",
    in_use: inUse,
    now: true,
    last_seen_s: 0,
  };
  try {
    const id = String(g.id ?? "");
    out.id = safeText(id);
    // The app's own readings carry this ending (lib/nativePad.ts).
    if (appPath && id.endsWith(" (app)")) out.input_path = appPath;
    if (out.input_path === "desktop_hid" && id.includes("(XInput)")) out.input_path = "desktop_xinput";
    out.index = Number(g.index) || 0;
    if (out.input_path === "android_forwarded_keys" && out.index === USB_PAD_INDEX) out.input_path = "android_usb";
    out.connected = g.connected !== false;
    out.mapping = safeText(g.mapping || "none");
    out.axes = g.axes?.length ?? 0;
    out.buttons = g.buttons?.length ?? 0;
    const act = (g as Gamepad & { vibrationActuator?: { type?: unknown; effects?: unknown } | null }).vibrationActuator;
    if (act) {
      out.vibration = {
        type: typeof act.type === "string" ? safeText(act.type) : null,
        effects: Array.isArray(act.effects) ? act.effects.slice(0, 8).map(safeText) : null,
      };
    }
    const haptics = (g as Gamepad & { hapticActuators?: unknown }).hapticActuators;
    if (Array.isArray(haptics)) {
      out.haptic_actuators = {
        count: haptics.length,
        types: haptics.slice(0, 4).map((h: { type?: unknown } | null) => safeText(h?.type ?? "?")),
      };
    }
  } catch (e) {
    out.error = message(e);
  }
  return out;
}

/** The controllers seen in this run of the app, by reader, place and name. */
const kept = new Map<string, { facts: PadFacts; at: number }>();
const keyOf = (f: PadFacts) => `${f.input_path}|${f.index}|${f.id}`;

/** The controllers listed now: the ones the app reads first, then what either reader has of a
 *  controller the app reads through the other (the browser's own entry when the app's reading
 *  takes its place, the app's reading when the browser's is used). Throws what the Gamepad API
 *  throws. */
function look(nav: Navigator | undefined, readPads: (nav: Navigator | undefined) => ReadonlyArray<Gamepad | null>): PadFacts[] {
  const own: Array<Gamepad | null> = [...(nav?.getGamepads?.() ?? [])];
  let read: ReadonlyArray<Gamepad | null> = own;
  let forwarded: ReadonlyArray<Gamepad | null> = [];
  try {
    read = readPads(nav);
    // With no browser list to go by, the app's readings are all there is (lib/nativePad.ts).
    forwarded = readPads(undefined);
  } catch {
    // The app's reading failed: the browser's own list stands.
  }
  const path = appReader();
  const pads: PadFacts[] = [];
  // By place and name, not by object: a browser may hand out a new object for the same
  // controller on every call.
  const listed = new Set<string>();
  const place = (f: PadFacts) => `${f.index}|${f.id}`;
  const add = (list: ReadonlyArray<Gamepad | null>, inUse: boolean) => {
    for (const g of list) {
      if (!g) continue;
      const f = factsOf(g, path, inUse);
      if (listed.has(place(f))) continue;
      listed.add(place(f));
      pads.push(f);
    }
  };
  add(read, true);
  add(own, false);
  add(forwarded, false);
  return pads;
}

function remember(pads: PadFacts[], now: number): void {
  for (const f of pads) kept.set(keyOf(f), { facts: f, at: now });
  // The oldest go first.
  while (kept.size > MAX_PADS) {
    let oldest: string | null = null;
    let at = Infinity;
    for (const [k, v] of kept) {
      if (v.at < at) {
        at = v.at;
        oldest = k;
      }
    }
    if (oldest === null) break;
    kept.delete(oldest);
  }
}

/** Note the controllers listed now. Never throws. */
export function noteControllers(now = Date.now()): void {
  try {
    remember(look(typeof navigator === "undefined" ? undefined : navigator, gamepadsHere), now);
  } catch {
    // Nothing noted this time.
  }
}

let watching = false;

/** Note controllers as they come and go (once, at start-up): a report made after playing still
 *  has them, though the browser lists none while nothing is pressed. */
export function watchControllers(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.addEventListener("gamepadconnected", () => noteControllers());
  window.addEventListener("gamepaddisconnected", (e) => {
    // Listed until now, whenever it was noted last.
    const gone = (e as GamepadEvent).gamepad;
    if (gone) for (const k of kept.values()) if (k.facts.index === gone.index && k.facts.id === safeText(gone.id)) k.at = Date.now();
    noteControllers();
  });
}

/** Where the PS5's controller effects went in each kept session, oldest first. `desktopApp`: the
 *  app with a DualSense writer of its own. Exported for tests. */
export function feedbackSummary(sessions: ReadonlyArray<RpClientSession>, desktopApp: boolean): PadFeedbackSummary[] {
  const out: PadFeedbackSummary[] = [];
  for (const s of sessions) {
    if (s.pad_feedback) out.push({ started_at: s.started_at, ended_at: s.ended_at, ...padFeedbackCounts(s.pad_feedback, desktopApp || !!s.pad_feedback.light_sent) });
  }
  return out;
}

function webView(nav: Navigator | undefined): ControllersReport["web_view"] {
  const has = (name: string): boolean => {
    try {
      return !!nav && name in nav;
    } catch {
      return false;
    }
  };
  return {
    gamepad_api: has("getGamepads"),
    web_hid: has("hid"),
    web_usb: has("usb"),
    web_bluetooth: has("bluetooth"),
    vibration_api: has("vibrate"),
    secure_context: typeof isSecureContext === "boolean" ? isSecureContext : null,
  };
}

/** `p`'s answer, or null when it fails or takes longer than `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(null);
      },
    );
  });
}

export interface ControllerProbes {
  nav: Navigator | undefined;
  /** The controllers as the app reads them (lib/padUsb.ts `gamepadsHere`). */
  readPads: (nav: Navigator | undefined) => ReadonlyArray<Gamepad | null>;
  sessions: () => RpClientSession[];
  /** The desktop app's own view; null outside it. */
  desktop: () => Promise<unknown>;
  /** The Android app's inventory; null outside it. */
  android: () => Promise<AndroidInventory | null>;
  /** The Android app's controller on USB; null outside it. */
  usb: () => Promise<unknown>;
  desktopApp: boolean;
  now: () => number;
}

function defaults(): ControllerProbes {
  const desktopApp = isTauriEnv() && !isMobile();
  return {
    nav: typeof navigator === "undefined" ? undefined : navigator,
    readPads: gamepadsHere,
    sessions: rpClientSessions,
    desktop: () => (desktopApp ? within(invoke<unknown>("pad_controllers_report"), DESKTOP_WAIT_MS) : Promise.resolve(null)),
    android: () => androidControllerInventory(),
    usb: () => (usbPadAvailable() ? within(invoke<unknown>("pad_usb_state"), DESKTOP_WAIT_MS) : Promise.resolve(null)),
    desktopApp,
    now: () => Date.now(),
  };
}

/** The report's `controllers` section. Never throws. */
export async function collectControllers(over: Partial<ControllerProbes> = {}): Promise<ControllersReport> {
  const d = { ...defaults(), ...over };
  const now = d.now();
  let listedNow: PadFacts[] = [];
  let apiError: string | null = null;
  try {
    listedNow = look(d.nav, d.readPads);
    remember(listedNow, now);
  } catch (e) {
    apiError = message(e);
  }
  const listed = new Set(listedNow.map(keyOf));
  const earlier = [...kept.values()]
    .filter((k) => !listed.has(keyOf(k.facts)))
    .sort((a, b) => b.at - a.at)
    .map((k) => ({ ...k.facts, now: false, in_use: false, last_seen_s: Math.max(0, Math.round((now - k.at) / 1000)) }));
  const all = [...listedNow, ...earlier];
  let feedback: PadFeedbackSummary[] = [];
  try {
    feedback = feedbackSummary(d.sessions(), d.desktopApp);
  } catch {
    // No sessions to tell of.
  }
  const safely = async <T>(work: () => Promise<T>): Promise<T | null> => {
    try {
      return await work();
    } catch {
      return null;
    }
  };
  const [desktop, android, usb] = await Promise.all([safely(d.desktop), safely(d.android), safely(d.usb)]);
  return {
    web_view: webView(d.nav),
    app_reader: appReader(),
    seen: listedNow.length ? "now" : earlier.length ? "earlier" : "none seen yet",
    note: all.length ? null : NONE_YET,
    gamepad_api_error: apiError,
    pads: all.slice(0, MAX_PADS),
    more: Math.max(0, all.length - MAX_PADS),
    ps5_feedback: feedback,
    desktop_app: withoutIdentifiers(desktop),
    android_app: withoutIdentifiers(android) as AndroidInventory | null,
    android_usb: withoutIdentifiers(usb),
  };
}

const yn = (v: unknown): string => (v === true ? "yes" : v === false ? "no" : "unknown");

function padLine(p: PadFacts): string {
  const vib = p.vibration
    ? `vibration ${p.vibration.type ?? "?"}${p.vibration.effects ? ` (${p.vibration.effects.join(", ") || "no effects listed"})` : ""}`
    : "no vibration actuator";
  const when = p.now ? "" : `, seen ${p.last_seen_s} s ago`;
  const layout = p.mapping === "none" ? "no standard layout" : `${p.mapping} layout`;
  return `"${p.id}" ${layout}, ${p.axes} axes, ${p.buttons} buttons, ${vib}, read through ${p.input_path}${p.in_use || !p.now ? "" : " (not used)"}${when}`;
}

const size = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

/** The app's inventory in a line: what it is, and how many of what. */
function androidLine(a: AndroidInventory): string {
  if (a.error) return `Android inventory: ${a.error}`;
  const build = (a.build ?? {}) as Record<string, unknown>;
  const devices = Array.isArray(a.input_devices) ? (a.input_devices as Array<Record<string, unknown>>) : [];
  const pads = devices.filter((d) => Array.isArray(d.source_names) && d.source_names.some((s) => s === "gamepad" || s === "joystick"));
  const vibrator = (((a.system_vibrator ?? {}) as Record<string, unknown>).default ?? {}) as Record<string, unknown>;
  const audio = (a.audio ?? {}) as Record<string, unknown>;
  const what = [build.manufacturer, build.model, build.device ? `(${String(build.device)})` : ""].filter(Boolean).join(" ");
  // Each controller as the system has it: what it could shake, light up and feel with.
  const named = pads
    .slice(0, 3)
    .map(
      (d) =>
        `"${String(d.name ?? "?")}" ${String(d.vendor_id ?? "?")}:${String(d.product_id ?? "?")} with ${size(d.vibrators)} vibrators, ${size(d.lights)} lights, ${size(d.sensors)} sensors`,
    )
    .join("; ");
  return `Android inventory: ${what || "unknown device"}, API ${String(build.sdk_int ?? "?")}; ${devices.length} input devices, ${pads.length} of them controllers${named ? ` (${named})` : ""}; its own vibrator ${yn(vibrator.has_vibrator)}; haptics as sound ${yn(audio.haptic_playback_supported)}${a.complete === false ? `; cut short at ${String(a.state ?? "?")}` : ""}`;
}

function desktopLine(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const d = v as { supported?: boolean; hid_access?: boolean; sony_pads?: Array<Record<string, unknown>>; output_ok?: boolean; reader_running?: boolean; haptics_audio?: string };
  if (d.supported === false) return null;
  const pads = (d.sony_pads ?? []).map((p) => `${String(p.model)} ${String(p.vendor_id)}:${String(p.product_id)} on ${String(p.bus)}`);
  return `The app's own controller reader: ${d.hid_access === false ? "no HID access" : pads.length ? [...new Set(pads)].join(", ") : "no Sony controller"}; reading ${yn(d.reader_running)}, effects reach it ${yn(d.output_ok)}, haptics sound ${d.haptics_audio || "?"}`;
}

/** The controller on USB in a line; nothing while the app never tried. */
function usbLine(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const u = v as Record<string, unknown> & { last_error?: { step?: unknown; error?: unknown } | null };
  if (!u.asked && !u.taken && !u.healed && u.state === "off") return null;
  const n = (k: string) => String(u[k] ?? 0);
  return [
    `Controller on USB: ${String(u.state)}${u.model ? ` (${String(u.model)})` : ""}`,
    `asked ${n("asked")}, allowed ${n("allowed")}, refused ${n("refused")}`,
    `taken ${n("taken")}, given back ${n("given_back")}, unplugged ${n("unplugged")}, left behind and given back at the next start ${n("healed")}`,
    `Android had it again ${yn(u.system_has_it_again)}${u.last_reason ? ` (${String(u.last_reason)})` : ""}`,
    `reports read ${n("reports_read")}, written ${n("reports_written")}, errors ${n("read_errors")} and ${n("write_errors")}${u.last_error ? `, the last ${String(u.last_error.error)} (${String(u.last_error.step)})` : ""}`,
  ].join("; ");
}

/** The fine vibration of a Portal's own controller in a line; nothing before a stream with one. */
function fineLine(v: unknown): string | null {
  const f = (v as { fine?: Record<string, unknown> | null } | null)?.fine;
  if (!f || typeof f.switch_on !== "boolean") return null;
  const n = (k: string) => String(f[k] ?? 0);
  return [
    `Fine vibration: switch ${f.switch_on ? "on" : "off"}, ${String(f.state)}${f.why ? ` (${String(f.why)})` : ""}`,
    `the controller's sound card ${yn(f.card)}, in the kernel's list ${String(f.kernel_card ?? "unknown")}`,
    `players created ${n("players_created")}${typeof f.player_error === "number" ? `, refused with ${f.player_error}` : ""}`,
    `frames played ${n("frames_played")}, dropped ${n("frames_dropped")}, left out ${n("frames_left_out")}`,
  ].join("; ");
}

/** report.md's lines about controllers. Exported for tests. */
export function controllerLines(c: ControllersReport | null): string[] {
  if (!c) return [];
  const out: string[] = [];
  const count = c.pads.length + c.more;
  out.push(
    c.seen === "none seen yet"
      ? `Controllers: none seen yet (${NONE_YET})`
      : `Controllers (${c.seen === "now" ? "listed now" : "seen earlier, none listed now"}): ${c.pads.map(padLine).join("; ")}${c.more ? `; and ${c.more} more` : ""}${count > 1 ? ` (${count} in all)` : ""}`,
  );
  const w = c.web_view;
  out.push(
    `Controller access in this web view: Gamepad API ${yn(w.gamepad_api)}, WebHID ${yn(w.web_hid)}, WebUSB ${yn(w.web_usb)}, Web Bluetooth ${yn(w.web_bluetooth)}; the app's own reader: ${c.app_reader ?? "none"}`,
  );
  const last = c.ps5_feedback[c.ps5_feedback.length - 1];
  if (last) out.push(`PS5 controller effects, last Remote Play session${last.ended_at === null ? " (still running)" : ""}: ${padFeedbackLine(last)}`);
  const desktop = desktopLine(c.desktop_app);
  if (desktop) out.push(desktop);
  if (c.android_app) out.push(androidLine(c.android_app));
  const usb = usbLine(c.android_usb);
  if (usb) out.push(usb);
  const fine = fineLine(c.android_usb);
  if (fine) out.push(fine);
  return out;
}

/** For tests: forget the controllers seen. */
export function resetControllersSeen(): void {
  kept.clear();
  watching = false;
}
