/**
 * Remove one installed add-on from the console through Sony (engine `/api/ps5/addon/uninstall`),
 * as Settings > Storage deletes it. The package it came from is not touched, so the add-on
 * installs again from it.
 */
import { getEngineUrl } from "../state/engine";
import { mgmtAddr } from "../lib/addr";

/** Whether the console's helper can remove an add-on (false on any doubt). */
export async function consoleCanUninstallAddon(host: string): Promise<boolean> {
  try {
    const res = await fetch(
      `${getEngineUrl()}/api/ps5/addon/uninstall?addr=${encodeURIComponent(mgmtAddr(host))}`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) return false;
    const j = (await res.json().catch(() => ({}))) as { available?: unknown };
    return j.available === true;
  } catch {
    return false;
  }
}

/**
 * Remove the add-on `label` (its folder under `/user/addcont/<titleId>`) of `titleId`. `ok` once
 * its folder is gone; else `reason`: `not_installed`, `unsupported`, `refused` (with Sony's `rc`),
 * `still_there`, `timeout`, or what failed on the way.
 */
export async function consoleUninstallAddon(
  host: string,
  titleId: string,
  label: string,
): Promise<{ ok: boolean; reason: string; rc: string }> {
  try {
    const res = await fetch(`${getEngineUrl()}/api/ps5/addon/uninstall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ addr: mgmtAddr(host), title_id: titleId, label }),
      signal: AbortSignal.timeout(60_000),
    });
    const j = (await res.json().catch(() => ({}))) as {
      ok?: unknown;
      reason?: unknown;
      rc?: unknown;
    };
    if (res.ok && j.ok === true) return { ok: true, reason: "", rc: "" };
    return {
      ok: false,
      reason:
        typeof j.reason === "string" && j.reason
          ? j.reason
          : `http_${res.status}`,
      rc: typeof j.rc === "string" ? j.rc : "",
    };
  } catch (e) {
    return {
      ok: false,
      reason: e instanceof Error ? e.message : String(e),
      rc: "",
    };
  }
}
