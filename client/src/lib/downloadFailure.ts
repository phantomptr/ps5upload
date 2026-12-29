import { humanizeJobErrorReason, type JobSnapshot } from "../api/ps5";
import { formatBytes } from "./format";
import { trStatic } from "./trStatic";

/** The reasons that only mean the PS5 was away. The engine keeps what has arrived for them
 *  (`connection_lost` in ps5upload-ava1/src/download.rs). */
const PS5_WAS_AWAY = new Set([
  "ava1_no_progress",
  "console_rest_mode",
  "ava1_unreachable",
  "ava1_busy",
  "ava1_open_timeout",
]);

/** Why a download ended. For one whose connection broke down: in plain words, with how far it got
 *  and, where the engine goes on from there (`goesOn`), that starting it again is enough. */
export function downloadFailure(
  snap: Pick<JobSnapshot, "error" | "error_reason">,
  had: { got: number; total: number },
  goesOn = false,
): string {
  const raw = snap.error ?? "download failed";
  if (!snap.error_reason || !PS5_WAS_AWAY.has(snap.error_reason)) return raw;
  // Not the upload's words, which promise that waking the PS5 is enough.
  const why =
    snap.error_reason === "console_rest_mode"
      ? trStatic(
          "download_rest_mode",
          "The PS5 is in rest mode. Wake it before you start the download again.",
        )
      : (humanizeJobErrorReason(snap.error_reason) ?? raw);
  if (!goesOn || had.got <= 0 || had.total <= 0) return why;
  const vars = { got: formatBytes(had.got), total: formatBytes(had.total) };
  return `${why} ${trStatic(
    "download_goes_on",
    "{got} of {total} had arrived. Start the same download into the same folder again, and it goes on from there.",
    vars,
  )}`;
}
