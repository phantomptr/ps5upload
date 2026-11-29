// The account IDs this app set, per console and user, kept on this device (#971).
//
// An account ID set here can be gone after the PS5 restarts (seen after a restart that followed
// the offline sign-in on 13.60). Kept here, Play › Set up can say so and put the same ID back in
// one press: the same ID matters, saves made under it are tied to it.

import { hostOf } from "../../lib/addr";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";
import { accountIdHexDigits } from "./accountId";

const KEY = "ps5upload.account_ids.v1";

export interface KeptAccountId {
  /** 0x-prefixed hex, as written. */
  id: string;
  /** The user's name when it was written (said back to the user). */
  name: string;
}

type Kept = Record<string, KeptAccountId>;

/** By the console's address alone: Accounts writes it from a helper address, Play › Set up reads
 *  it with the host as typed, which may carry a port. */
function keyOf(host: string, uid: number): string {
  return `${hostOf(host.trim())}|${uid >>> 0}`;
}

function load(): Kept {
  try {
    const v = JSON.parse(safeGetItem(KEY) ?? "{}") as unknown;
    if (!v || typeof v !== "object") return {};
    const out: Kept = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const e = x as Partial<KeptAccountId> | null;
      if (e && typeof e.id === "string" && accountIdHexDigits(e.id) !== null) {
        out[k] = { id: e.id, name: typeof e.name === "string" ? e.name : "" };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Remember the account ID just written (and read back) for this console's user. */
export function keepAccountId(host: string, uid: number, id: string, name: string): void {
  if (!host.trim() || !uid || accountIdHexDigits(id) === null) return;
  const all = load();
  all[keyOf(host, uid)] = { id, name };
  safeSetItem(KEY, JSON.stringify(all));
}

/** The account ID this app last set for this console's user, or null. */
export function keptAccountId(host: string, uid: number): KeptAccountId | null {
  if (!host.trim() || !uid) return null;
  return load()[keyOf(host, uid)] ?? null;
}

/** The same 8 bytes, whatever the spelling ("0x00ab" and "0xAB", hex or decimal). An absent or
 *  zero id is the same as no id. */
export function sameAccountId(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (x: string | null | undefined) => (accountIdHexDigits(x) ?? "").replace(/^0+/, "");
  return norm(a) === norm(b);
}

/** The ID this app set for the user is no longer on the console: the slot reads another one, or
 *  none. */
export function keptIdLost(kept: KeptAccountId | null, current: string | null | undefined): boolean {
  return !!kept && !sameAccountId(kept.id, current);
}

/** A user this app set an account ID for. */
export interface KeptUser extends KeptAccountId {
  uid: number;
}

/** The users this app set an account ID for on this console that the console no longer lists
 *  (#971: on a Japan model set to another language, the user was gone after the change). An empty
 *  or unread list says nothing, so nobody is called gone on it. */
export function keptUsersGone(host: string, knownUids: readonly number[]): KeptUser[] {
  if (!host.trim() || knownUids.length === 0) return [];
  const known = new Set(knownUids.map((u) => u >>> 0));
  const prefix = `${hostOf(host.trim())}|`;
  const out: KeptUser[] = [];
  for (const [k, v] of Object.entries(load())) {
    if (!k.startsWith(prefix)) continue;
    const uid = Number(k.slice(prefix.length));
    if (!Number.isInteger(uid) || uid <= 0 || known.has(uid >>> 0)) continue;
    out.push({ uid: uid >>> 0, ...v });
  }
  return out.sort((a, b) => a.uid - b.uid);
}

/** Forget the ID kept for this console's user: the user was deleted on purpose, or the note
 *  about it was read. */
export function forgetAccountId(host: string, uid: number): void {
  if (!host.trim() || !uid) return;
  const all = load();
  if (!(keyOf(host, uid) in all)) return;
  delete all[keyOf(host, uid)];
  safeSetItem(KEY, JSON.stringify(all));
}

/** What the console holds right after this app set an account ID, from the helper's answer and a
 *  fresh read of the users:
 *  - `user_gone`: the user it was set for is no longer in the console's list;
 *  - `id_not_kept`: the account reads another ID (`got`), or none;
 *  - `fine`: the user is there and the ID is the one asked for. */
export type IdChangeOutcome = { kind: "fine" } | { kind: "user_gone" } | { kind: "id_not_kept"; got: string };

export function idChangeOutcome(
  wanted: string,
  /** The ID the helper read back in the same call. */
  ackId: string | null | undefined,
  target: { slot: number; uid?: number | null },
  /** The users and accounts read again afterwards, or null when that read failed: then only the
   *  helper's own answer counts. */
  after: { users: readonly { uid: number }[]; slots: readonly { slot: number; id: string }[] } | null,
): IdChangeOutcome {
  if (after && target.uid && after.users.length > 0) {
    const uid = target.uid >>> 0;
    if (!after.users.some((u) => u.uid >>> 0 === uid)) return { kind: "user_gone" };
  }
  if (!sameAccountId(ackId, wanted)) return { kind: "id_not_kept", got: ackId ?? "" };
  const row = after?.slots.find((x) => x.slot === target.slot);
  if (row && !sameAccountId(row.id, wanted)) return { kind: "id_not_kept", got: row.id };
  return { kind: "fine" };
}
