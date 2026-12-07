/**
 * Cancel on the console an install it has already taken (#1017; engine
 * `/api/ps5/install/cancel`). Stopping the app's install job stops sending the package, but the
 * PS5 keeps the download; this asks the PS5 to cancel it itself, as its Downloads list does, and
 * it deletes what it installed so far. Not tested on a PS5 yet.
 */
import { getEngineUrl } from "../state/engine";
import { mgmtAddr } from "../lib/addr";

export type InstallCancelKind = "game" | "app" | "patch" | "dlc";

/** A package's PARAM.SFO category as the helper's kind, or null for one it does not cancel. */
export function cancelKindOf(category: string | null | undefined): InstallCancelKind | null {
  const c = (category ?? "").toLowerCase();
  if (c === "gd") return "game";
  if (c === "gp" || c === "dp") return "patch";
  if (c === "ac") return "dlc";
  if (c.startsWith("gd")) return "app";
  return null;
}

/** Whether the console's helper can cancel a taken install (false on any doubt). */
export async function consoleCanCancelInstall(host: string): Promise<boolean> {
  try {
    const res = await fetch(
      `${getEngineUrl()}/api/ps5/install/cancel?addr=${encodeURIComponent(mgmtAddr(host))}`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) return false;
    const j = (await res.json().catch(() => ({}))) as { available?: unknown };
    return j.available === true;
  } catch {
    return false;
  }
}

/** The console's answer: ok, or why not (`no_task`: it has no download for that package). */
export async function consoleCancelInstall(
  host: string,
  contentId: string,
  kind: InstallCancelKind,
): Promise<{ ok: boolean; reason: string }> {
  try {
    const res = await fetch(`${getEngineUrl()}/api/ps5/install/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ addr: mgmtAddr(host), content_id: contentId, kind }),
      signal: AbortSignal.timeout(60_000),
    });
    const j = (await res.json().catch(() => ({}))) as { ok?: unknown; reason?: unknown };
    if (res.ok && j.ok === true) return { ok: true, reason: "" };
    return { ok: false, reason: typeof j.reason === "string" ? j.reason : `http_${res.status}` };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
