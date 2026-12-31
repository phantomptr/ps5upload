import { isOnThisComputer } from "./remotePath";
import { isStreamUnreachableError } from "./networkFix";

/** The bits of a queue item this needs (kept narrow so tests need no whole QueueItem). */
export interface StreamFailFacts {
  status: string;
  sourceKind?: string;
  install?: { via?: string; source?: string } | null;
  error?: string | null;
  /** The engine said the PS5 could not reach this computer (in whatever language `error` is). */
  streamUnreachable?: boolean;
}

/** An error that looks like the PS5 could not fetch from this computer, or lost the connection
 *  part way: the cases where this computer's firewall or network is worth a look. No error
 *  text, or a translated one this English check cannot read, counts too (nothing says
 *  otherwise). */
export function looksLikeConnectionError(raw: string | null | undefined): boolean {
  if (!raw || !raw.trim()) return true;
  // A translated message cannot be read here: keep the hint as it always was.
  if (/[\u0080-\uFFFF]/.test(raw)) return true;
  // The PS5 itself has no network: nothing on this computer to change.
  if (/0x80B21121|not connected to a network/i.test(raw)) return false;
  return /time[ds]? ?out|timeout|connection|connect|reach|network|socket|stalled|refused|reset by peer|unreachable|0x80B2116F/i.test(
    raw,
  );
}

/**
 * What a failed install row offers when it was a Stream & install of a file on this computer.
 *
 * - `retryViaUpload`: the row can be re-run as Upload & install (only a local file can), which
 *   copies the package to the PS5 first and needs no connection back.
 * - `hint`: a line under the error. Not when the error already is the unreachable-stream
 *   guidance, which names the firewall itself and comes with its own network fix buttons.
 * - `firewall`: the hint names this computer's firewall: only when the error looks like a
 *   connection problem. Any other error (the PS5 refused the package, another install was
 *   running, ...) gets the plain "Retry via upload" line: blaming the firewall there sent people
 *   the wrong way.
 */
export function streamInstallFailHelp(item: StreamFailFacts): {
  retryViaUpload: boolean;
  hint: boolean;
  firewall: boolean;
} {
  const localStream =
    item.status === "failed" &&
    item.sourceKind === "install" &&
    item.install?.via === "stream" &&
    !!item.install.source &&
    isOnThisComputer(item.install.source);
  const hint = localStream && !item.streamUnreachable && !isStreamUnreachableError(item.error);
  return {
    retryViaUpload: localStream,
    hint,
    firewall: hint && looksLikeConnectionError(item.error),
  };
}
