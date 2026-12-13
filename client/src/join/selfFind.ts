// The hub's side of a "Play from another device" code (hub PROTOCOL.md "Self codes"):
// `GET /self/find?l=<lid>` gives the blobs left under that lookup id, at most a few; the page
// opens the one that is its own with the code (selfCode.ts). Every lookup counts against this
// device (a right code too: the hub can't tell), so the answer says how many tries are left.

import {
  normalizeSelfCode,
  openSelfBlob,
  selfBlobKey,
  selfLookupId,
  type SelfTicket,
} from "./selfCode";

export type SelfFind =
  | { kind: "found"; ticket: SelfTicket }
  /** No blob opens with this code: wrong, used, or older than 10 minutes. */
  | { kind: "wrong"; triesLeft: number | null }
  /** Too many tries from here for now. */
  | { kind: "busy"; retryS: number }
  /** A hub from before codes (its 404 has no word of its own). */
  | { kind: "old_hub" }
  | { kind: "unreachable" }
  /** Not a code at all (the field checks first; kept for safety). */
  | { kind: "invalid" };

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** Reads the hub's answer (status and JSON body, null when it had none): the blobs, or why not. */
export function readSelfFind(
  status: number,
  json: unknown,
  viaEngine = false,
):
  | { blobs: string[]; triesLeft: number | null }
  | Exclude<SelfFind, { kind: "found" | "invalid" }> {
  const o =
    json && typeof json === "object" && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : null;
  const tries = num(o?.tries_left);
  if (status === 200 && o && Array.isArray(o.b)) {
    return {
      blobs: o.b.filter((b): b is string => typeof b === "string").slice(0, 8),
      triesLeft: tries,
    };
  }
  // This app's engine from before 13.1.36 has no such route.
  if (status === 404 && viaEngine && !o?.why && o?.error) return { kind: "old_hub" };
  if (status === 404)
    return o?.why === "no_code"
      ? { kind: "wrong", triesLeft: tries }
      : { kind: "old_hub" };
  if (status === 429)
    return {
      kind: "busy",
      retryS: Math.max(1, Math.min(600, num(o?.retry_s) ?? 60)),
    };
  return { kind: "unreachable" };
}

/** Looks the code up on the hub at `base` (`https://hub…`) and opens its blob. */
export async function findSelf(
  text: string,
  base: string,
  o: {
    fetchImpl?: typeof fetch;
    rounds?: number;
    timeoutMs?: number;
    /** `base` is this app's engine (its page's origin is not one the hub takes): asked there,
     *  with the same lookup id and nothing else. */
    viaEngine?: boolean;
  } = {},
): Promise<SelfFind> {
  const code = normalizeSelfCode(text);
  if (!code) return { kind: "invalid" };
  let lid: string;
  try {
    lid = await selfLookupId(code);
  } catch {
    return { kind: "unreachable" };
  }
  // The slow key starts while the hub answers.
  const key = selfBlobKey(code, lid, o.rounds);
  key.catch(() => {});
  const ac =
    typeof AbortController === "function" ? new AbortController() : null;
  const t = setTimeout(() => ac?.abort(), o.timeoutMs ?? 10_000);
  let status = 0;
  let json: unknown = null;
  try {
    const r = await (o.fetchImpl ?? fetch)(`${base}${o.viaEngine ? "/api/join/self/find" : "/self/find"}?l=${lid}`, {
      credentials: "omit",
      cache: "no-store",
      ...(ac ? { signal: ac.signal } : {}),
    });
    status = r.status;
    json = await r.json().catch(() => null);
  } catch {
    // No answer: `status` stays 0.
  } finally {
    clearTimeout(t);
  }
  const read = readSelfFind(status, json, o.viaEngine);
  if (!("blobs" in read)) return read;
  try {
    const k = await key;
    for (const b of read.blobs) {
      const ticket = await openSelfBlob(k, lid, b);
      if (ticket) return { kind: "found", ticket };
    }
  } catch {
    return { kind: "unreachable" };
  }
  return { kind: "wrong", triesLeft: read.triesLeft };
}
