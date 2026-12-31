// What the Android app itself can read about controllers, for a bug report: every input device
// with its ids, sources, axes and gamepad keys, its vibrators, lights and sensors, the device's own
// vibrator, the sound outputs (haptics can travel as extra sound channels), the USB devices by id,
// what an app may see of the kernel's HID files, and the build facts that tell one device from
// another (ControllerInventory.kt, step 22 of scripts/release/android-postinit-patch.sh).
//
// Nobody on the project has every Android device (a PlayStation Portal, #1435): this is how a
// report from one shows how its built-in controls appear to an app. Asked only when a report is
// made; never a serial number, an address, an account or a list of apps.
//
// The app collects on a thread of its own, so the page asks, waits a little and takes what is
// there: a device whose system hangs on one question still answers the others.

interface ControllersBridge {
  start(): void;
  /** "idle", "running:<part>" or "done". */
  state(): string;
  /** The JSON collected so far (all of it once the state is "done"). */
  take(): string;
}

/** How long a report waits for the app's answer. */
export const ANDROID_INVENTORY_WAIT_MS = 4000;
const STEP_MS = 100;
/** A longer answer is not parsed (the app caps its own at far less). */
const MAX_CHARS = 600_000;

export interface AndroidInventory {
  /** False: the wait ran out, and `state` names the part the app was reading. */
  complete?: boolean;
  state?: string;
  waited_ms?: number;
  error?: string;
  [part: string]: unknown;
}

function bridge(): ControllersBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { PS5UploadControllers?: ControllersBridge }).PS5UploadControllers;
}

/** The app's inventory; null where there is no such app (a browser, the desktop app, an iPhone, an
 *  Android app from before 14.0.21). Never throws. */
export async function androidControllerInventory(
  o: {
    bridge?: ControllersBridge;
    waitMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<AndroidInventory | null> {
  const b = o.bridge ?? bridge();
  if (!b) return null;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? (() => Date.now());
  const t0 = now();
  try {
    b.start();
    const until = t0 + (o.waitMs ?? ANDROID_INVENTORY_WAIT_MS);
    while (b.state() !== "done" && now() < until) await sleep(STEP_MS);
    const text = String(b.take() ?? "");
    if (text.length > MAX_CHARS) return { error: `the app's answer is too long (${text.length} characters)`, waited_ms: now() - t0 };
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "the app's answer is not an object", waited_ms: now() - t0 };
    return { ...(parsed as AndroidInventory), waited_ms: now() - t0 };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e), waited_ms: now() - t0 };
  }
}
