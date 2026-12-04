// The offline sign-in this app last ran, per console, kept on this device (#971, #990).
//
// np-fake-signin writes its files and settings at once, but the PS5 only uses them after a
// restart. Play › Set up read the files, ticked the sign-in step seconds after the run and moved
// on to pairing, which the console then refused (80108b03). With the user and the console's boot
// time from the moment of the run kept here, the checklist can say "restart first", and after the
// restart say what became of that user: still there, or gone from the PS5.

import type { NpState, ProfileInfo, RemotePlayReadiness } from "../../api/ps5";
import { hostOf } from "../../lib/addr";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";

const KEY = "ps5upload.np_signin_runs.v1";

export interface SignInMark {
  /** The user np-fake-signin was run for. */
  uid: number;
  /** Its account slot then. */
  slot: number;
  /** Its name then (said back to the user). */
  name: string;
  /** When the console had booted, seconds on its own clock, or null when it could not be read
   *  (an older helper): then the restart can't be told and the step is not held back. */
  bootSec: number | null;
  /** The np-fake-signin release sent ("v1.4"), when the app got it from the project; null for a
   *  file the user picked (its version can't be told). Absent on a mark from an older version. */
  version?: string | null;
  /** Where the copy sent came from: the project's release (`project`) or a file picked (`file`). */
  from?: "project" | "file";
}

type Kept = Record<string, SignInMark>;

function load(): Kept {
  try {
    const v = JSON.parse(safeGetItem(KEY) ?? "{}") as unknown;
    if (!v || typeof v !== "object") return {};
    const out: Kept = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const e = x as Partial<SignInMark> | null;
      if (!e || typeof e.uid !== "number" || !e.uid) continue;
      out[k] = {
        uid: e.uid >>> 0,
        slot: typeof e.slot === "number" ? e.slot : 0,
        name: typeof e.name === "string" ? e.name : "",
        bootSec: typeof e.bootSec === "number" && e.bootSec > 0 ? e.bootSec : null,
        ...(typeof e.version === "string" ? { version: e.version } : {}),
        ...(e.from === "project" || e.from === "file" ? { from: e.from } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

const keyOf = (host: string) => hostOf(host.trim());

/** Remember the sign-in just run (and read back) on this console. */
export function keepSignInMark(host: string, mark: SignInMark): void {
  if (!host.trim() || !mark.uid) return;
  const all = load();
  all[keyOf(host)] = { ...mark, uid: mark.uid >>> 0 };
  safeSetItem(KEY, JSON.stringify(all));
}

/** The sign-in this app last ran on this console, or null. */
export function signInMark(host: string): SignInMark | null {
  if (!host.trim()) return null;
  return load()[keyOf(host)] ?? null;
}

/** Forget it: the step is done, the sign-in was undone, or the user said to go on without. */
export function clearSignInMark(host: string): void {
  if (!host.trim()) return;
  const all = load();
  if (!(keyOf(host) in all)) return;
  delete all[keyOf(host)];
  safeSetItem(KEY, JSON.stringify(all));
}

/** Two readings of one boot can differ by a clock correction on the console. */
const SAME_BOOT_SLACK_S = 120;

/** What became of the last sign-in run:
 *  - `restart`: the console has not restarted since, so the sign-in is not in use yet;
 *  - `gone`: it restarted (or the restart can't be told) and that user is no longer on it;
 *  - `back`: it restarted (or the restart can't be told) and the user is still there. */
export type SignInPhase =
  | { kind: "none" }
  | { kind: "restart"; mark: SignInMark }
  | { kind: "gone"; mark: SignInMark }
  | { kind: "back"; mark: SignInMark };

/** Every user the console knows: its registry (a newer helper), else the users it lists. An
 *  empty or unread list says nothing, so nobody is called gone on it. */
export function knownUids(
  r: Pick<RemotePlayReadiness, "slots"> | null,
  info: Pick<ProfileInfo, "users"> | null,
): number[] {
  return r?.slots && r.slots.length > 0
    ? r.slots.map((s) => s.uid >>> 0)
    : (info?.users ?? []).map((u) => u.uid >>> 0);
}

export function signInPhase(
  mark: SignInMark | null,
  r: Pick<RemotePlayReadiness, "boot_time_sec" | "slots"> | null,
  info: Pick<ProfileInfo, "users"> | null,
): SignInPhase {
  if (!mark) return { kind: "none" };
  // Nothing read yet: nothing claimed.
  if (!r) return { kind: "none" };
  const bootNow = r.boot_time_sec && r.boot_time_sec > 0 ? r.boot_time_sec : null;
  if (mark.bootSec !== null && bootNow !== null && Math.abs(bootNow - mark.bootSec) <= SAME_BOOT_SLACK_S) {
    return { kind: "restart", mark };
  }
  const known = knownUids(r, info);
  if (known.length > 0 && !known.includes(mark.uid >>> 0)) return { kind: "gone", mark };
  return { kind: "back", mark };
}

/** The sign-in's files and settings are on the console for this account: what np-fake-signin
 *  leaves (an online ID and its auth file). Read back after a run, and by Play's checklist. */
export function npSignedIn(np: Pick<NpState, "online_id" | "auth_dat"> | null): boolean {
  return !!(np && np.online_id.trim() && np.auth_dat);
}

/** What the console holds of an account's sign-in, raw, for the screen and a bug report: never
 *  the online ID itself. */
export function signInFacts(np: NpState | null, r: Pick<RemotePlayReadiness, "boot_time_sec"> | null): string {
  const yn = (b: boolean) => (b ? "yes" : "no");
  const parts: string[] = [];
  if (np) {
    parts.push(
      `slot=${np.slot}`,
      `uid=0x${(np.uid >>> 0).toString(16).padStart(8, "0")}`,
      `online_id=${yn(!!np.online_id.trim())}`,
      `auth.dat=${yn(np.auth_dat)}`,
      `config.dat=${yn(np.config_dat)}`,
      `np_sub_account=${np.sub_account ?? "?"}`,
      `login_flag=${np.login_flag === null ? "?" : `0x${(np.login_flag >>> 0).toString(16)}`}`,
    );
  } else {
    parts.push("sign-in state=unread");
  }
  if (r?.boot_time_sec) parts.push(`boot=${r.boot_time_sec}`);
  return parts.join(" ");
}
