/**
 * Auto-resume-after-failure policy.
 *
 * The engine already retries at the SHARD level (`resumable_retry`, ~6 tries
 * with backoff). What this module governs is the QUEUE-runner level: when a
 * whole upload job dies — most importantly when the PS5 payload crashes
 * mid-transfer and the listener stops answering — should we automatically
 * heal and resume, or surface the failure?
 *
 * The recovery action (in uploadQueue's drain loop) is: wait a backoff, call
 * `ensurePayloadCurrent(host)` (which re-streams the payload ELF to :9021 if
 * the payload is down and waits until it reports healthy), then re-run the
 * upload. Because a resume re-runs reconcile — diffing local against what's
 * actually on the PS5 — the retry picks up exactly the unfinished files
 * (including the one that was mid-flight), so recovery is idempotent and can
 * never double-write.
 *
 * Auto-recovery only makes sense for failures a wait + re-deploy + resume can
 * actually fix: transport drops and payload-liveness problems. Failures that
 * are about the bytes/space/path themselves (out of space, file too big, path
 * rejected, source missing) would just loop on a guaranteed failure, so they
 * surface immediately. We default UNKNOWN reasons to recoverable — the attempt
 * budget bounds the wasted effort, and re-deploying a possibly-crashed payload
 * is cheap and safe.
 */

import { BLOCKED_HERE } from "./connectionBlocked";
import { isRestModeReason } from "./consolePower";

/** One initial attempt + this many automatic recovery attempts before the job
 *  is marked terminally failed and left for the manual Retry/Resume button. */
export const MAX_AUTO_RECOVER_ATTEMPTS = 3;

/** Backoff before each recovery attempt (index = attempt number, 0-based).
 *  Sized to give a crashed payload room to be re-sent and re-initialise
 *  (`ensurePayloadCurrent` itself then polls up to ~30 s for it to come up).
 *  The last value repeats if attempts somehow exceed the array. */
export const AUTO_RECOVER_BACKOFF_MS = [5_000, 15_000, 30_000] as const;

/** Backoff (ms) before recovery attempt `attempt` (0-based). */
export function autoRecoverBackoffMs(attempt: number): number {
  const i = Math.max(0, Math.min(attempt, AUTO_RECOVER_BACKOFF_MS.length - 1));
  return AUTO_RECOVER_BACKOFF_MS[i];
}

/** Payload `error_reason` substrings that are FATAL — retrying can't help, so
 *  auto-recovery is skipped and the failure surfaces immediately. Matched
 *  case-insensitively as substrings so `fs_write_failed_errno_28` etc. hit. */
const FATAL_REASON_SUBSTRINGS = [
  "errno_28", // ENOSPC — PS5 out of space
  "errno_27", // EFBIG — file exceeds the target filesystem's limit
  "insufficient_space",
  "no_space",
  "direct_writer_io_error", // humanised as "PS5 ran out of space mid-transfer"
  "path_not_allowed", // destination path the payload refuses to write
  "not_allowed",
  "tx_table_full", // payload is UP but saturated — re-deploy won't run, retry loops
  "corrupt", // direct_tx_corrupt etc. — data integrity, not transport
  "source_missing",
  "src_not_found",
  "source_names_made_up", // the NAS shows names Samba made up: a person has to rename them
  "file_too_large", // EFBIG: a file too big for the drive's format
  // The console has not accepted this app / the archive needs a password: only a person
  // can fix either (the pairing dialog, the password prompt). `helper_not_ava1` is NOT
  // here: no AVA1 listener means the helper is not running, and re-sending it is the fix.
  "not_paired",
  "password_needed",
  // The helper's transfer server did not start, or nothing is running: a retry changes nothing.
  // `helper_starting` is NOT here: it clears by waiting.
  "ava1_failed",
  "helper_not_running",
  // An archive the uploader cannot stream fails the same way every time (the engine's
  // zip_unsupported / 7z_unsupported / rar_unsupported and the ava1_7z_* / ava1_zip_* source reasons).
  "zip_unsupported",
  "7z_unsupported",
  "rar_unsupported",
] as const;

const AVA1_FATAL_REASON_PREFIXES = [
  "ava1_exists",
  // Another upload that can go on has its files there: a person continues or deletes it.
  "ava1_unfinished_there",
  // A file kept reading back from the PS5's drive different from what was sent (#783): the
  // console already sent it again twice; another run would only do the same.
  "ava1_verify_failed",
  // Data kept being damaged on the way (AVA1 1.0.28): a person has to look at the network or memory.
  "ava1_damaged",
  "ava1_cross_device",
  // Download/copy failures a retry cannot change (engine download.rs / copy.rs).
  "ava1_local_io",
  "ava1_bad_manifest",
  // AVA1 1.0.7: a symbolic link (or a file) where a folder of the job goes, on the PS5 or here.
  "ava1_path_link",
  "ava1_local_path",
  "ava1_copy_failed",
  "ava1_not_paired",
  "ava1_wrong_console",
  "ava1_no_identity",
  // RAR source failures (engine rar_source.rs RarReason): the same archive with
  // the same password fails the same way. The password ones mean "ask for the
  // password again" (UI prompt: Task 20); until then they are terminal.
  "ava1_rar_",
  "ava1_7z_",
  "ava1_zip_",
  // A tar or .zst: damaged, an unsafe path, a sparse file, a zstd window over this device's
  // memory cap. `tar_read_error` (the file stopped reading) is NOT here: it may clear.
  "ava1_tar_",
  "rar_password_required",
  "rar_password_wrong",
  // Console to console (#444): another device drives the send now (retrying here would take
  // it back), or adopting it needs newer helpers / a send that runs direct.
  "ava1_taken_over",
  "ava1_shared_jobs_unsupported",
  "ava1_cannot_watch",
] as const;

/** Local (no payload `reason`) error-message substrings that are FATAL. These
 *  are client-side problems a resume can't fix (the source moved, a local
 *  permission issue, the local disk filled). Connection-class messages
 *  (refused/reset/broken pipe/timeout) are intentionally absent — those ARE
 *  recoverable. Matched case-insensitively.
 *
 *  Kept deliberately SPECIFIC to local-filesystem failures. A bare "not found"
 *  was removed after hardware testing: a payload crash mid-commit surfaces
 *  "CommitTx rejected: tx_not_active" and a reconnect surfaces "host not
 *  found"-style transients — both are recoverable, and a broad "not found"
 *  would wrongly strand them. ENOENT on the *source* still matches via the
 *  precise "no such file" / "os error 2" forms. */
const FATAL_MESSAGE_SUBSTRINGS = [
  "no such file", // ENOENT — source file/dir is gone
  "source directory not found", // an unplugged drive
  "rar_password", // the prompt is what is needed, not three retries first
  // NOTE: ENOENT's numeric form ("os error 2") is matched separately via a
  // digit-anchored regex below — a plain substring "os error 2" also matches
  // "os error 20".."os error 29", which includes the TRANSIENT, recoverable
  // EMFILE (24) / ENFILE (23) "too many open files" errors. Folding those in
  // here would strand a large directory upload that a wait+retry could clear.
  "permission denied", // local EACCES on the source
  "no space left", // local disk full
  "enospc",
] as const;

/** ENOENT only — `(os error 2)` not followed by another digit, so it won't
 *  swallow `os error 20`..`os error 29` (EMFILE/ENFILE etc. are recoverable). */
const FATAL_ENOENT_NUMERIC = /os error 2(?!\d)/;

/**
 * Thrown when a step AFTER the bytes are committed fails — the post-upload
 * install, or the post-upload mount.
 *
 * Auto-recovery re-runs the *whole* queue item, which for a pkg means
 * re-uploading it. That is correct for a transport failure and pure waste
 * once the transfer has already committed: the file is on the console, and
 * nothing about sending it again changes whether Sony's installer accepts it.
 *
 * A user on 5.17.6 watched exactly that: a 5.93 GiB update failed to install,
 * and six seconds later the app started re-uploading the same file with no
 * prompt. `isAutoRecoverable` defaults unknown failures to recoverable — the
 * right default for the transport errors it was written for, and the wrong
 * one for an install rejection, whose message it had never seen.
 *
 * So the runner marks these failures by type rather than by wording. Message
 * matching would be a losing game: install errors are translated into 19
 * languages.
 */
export class PostUploadStepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostUploadStepError";
  }
}

export interface RecoverOptions {
  /** False where the helper cannot be sent (re-sending it is no recovery then). Default true. */
  canSendHelper?: boolean;
}

/**
 * Decide whether a failed upload job should be auto-recovered (wait +
 * re-deploy payload + resume) or surfaced as a terminal failure.
 *
 * @param reason  the payload's structured `error_reason`, or null for a
 *                local/connection failure that never reached the payload.
 * @param message the human error message (the only signal when `reason` is
 *                null).
 */
export function isAutoRecoverable(
  reason: string | null | undefined,
  message: string | null | undefined,
  opts: RecoverOptions = {},
): boolean {
  const r = (reason ?? "").toLowerCase();
  // No AVA1 listener: re-sending the helper is the recovery, but only where the caller can send
  // it (the desktop sends it itself; the browser build has the engine send it).
  if (r === "helper_not_ava1" && opts.canSendHelper === false) return false;
  if (FATAL_REASON_SUBSTRINGS.some((s) => r.includes(s))) return false;

  // AVA1 landed every byte and the console refused the commit/rename
  // (engine error_reason ava1_commit_exists / ava1_commit_cross_device,
  // the ps5upload_ava1::PostCommitKind pair). Re-running the item would
  // re-upload a file that is already on the console — the exact waste
  // this list exists to prevent. Matched as a PREFIX, not a substring:
  // a bare "ava1_commit" substring would also catch a future unrelated
  // reason and silently classify it as post-commit.
  if (r.startsWith("ava1_commit_")) return false;

  // AVA1 refusals that happen before any data moves and cannot change on a
  // retry (engine ps5upload_ava1::upload refusal_reason / SessionGate):
  // the destination is taken, it is on another device, the console refused
  // for a code we do not name, or this engine is not paired / talks to a
  // different console / has no identity. NOT ava1_unreachable: nothing was
  // listening, which a payload re-deploy can fix, so it stays recoverable.
  if (AVA1_FATAL_REASON_PREFIXES.some((p) => r.startsWith(p))) return false;
  // ava1_stalled (ERR_STALLED): the source stopped sending data while the link stayed
  // alive; the journal is kept, so a retry resumes. Deliberately not in the fatal list.
  // ava1_refused_<code>: fatal only for codes that are protocol/pairing/version
  // faults (1-6, gen.rs ERR_NOT_PAIRED..ERR_UNKNOWN_METHOD). Internal (7), busy
  // (8), unknown job (11), io (12), verify (13), credit (17) and any code we do
  // not know are transient, so they keep the default (recoverable).
  const refused = /^ava1_refused_(\d+)$/.exec(r);
  if (refused && Number(refused[1]) >= 1 && Number(refused[1]) <= 6) return false;

  // Only consult the raw message for fatality when there's no structured
  // reason — a payload that gave us a (non-fatal) reason has already told us
  // the real category; the message may incidentally contain a fatal-looking
  // word in its detail text.
  if (!reason) {
    const m = (message ?? "").toLowerCase();
    // The person stopped it (a copy from a saved server ends with just this).
    if (m === "cancelled" || m === "transfer_cancelled") return false;
    if (FATAL_MESSAGE_SUBSTRINGS.some((s) => m.includes(s))) return false;
    if (FATAL_ENOENT_NUMERIC.test(m)) return false; // ENOENT, not os error 20-29
  }

  // Default: transport/liveness failure → recoverable. Bounded by
  // MAX_AUTO_RECOVER_ATTEMPTS so an unknown-but-truly-fatal error still
  // surfaces after a few cheap tries.
  return true;
}

/** Whether a failure can be the helper's: only then is sending it again part of the recovery. It
 *  stops other work on that console, so a failed read of the source or a console that refused one
 *  write does not earn it: those just try again. */
export function recoveryResendsHelper(reason: string | null | undefined): boolean {
  const r = (reason ?? "").toLowerCase();
  return !(
    r === "source_read_failed" ||
    r === BLOCKED_HERE ||
    r === "ava1_stalled" ||
    r === "ava1_verify_failed" ||
    r === "ava1_damaged" ||
    /^ava1_refused_\d+$/.test(r)
  );
}

/**
 * The decision the queue runner actually makes: never auto-recover a failure
 * that happened after the upload committed, otherwise apply the reason/message
 * policy above.
 */
export function shouldAutoRecover(
  err: unknown,
  reason: string | null | undefined,
  message: string | null | undefined,
  opts: RecoverOptions = {},
): boolean {
  if (err instanceof PostUploadStepError) return false;
  return isAutoRecoverable(reason, message, opts);
}

/**
 * Whether a failed upload should wait for the console to wake instead of failing or spending
 * a recovery attempt.
 *
 * A console in rest mode cannot take bytes, and no amount of retrying or re-sending the helper
 * changes that: only a wake does, and a wake is the user's to make. So the row is parked
 * ("Waiting for the PS5 to wake") and resumes on the helper-up edge after the wake, in both
 * builds (the browser build cannot send the helper, but it still sees the helper come back).
 *
 * - the engine said so (`console_rest_mode`), or
 * - the console's power state reads rest and the failure is one a retry could fix at all
 *   (a full drive is still a full drive after the wake).
 *
 * Never after the bytes committed (PostUploadStepError): there is nothing left to re-send.
 */
export function shouldParkForWake(
  err: unknown,
  reason: string | null | undefined,
  message: string | null | undefined,
  asleep: boolean,
): boolean {
  if (err instanceof PostUploadStepError) return false;
  if (isRestModeReason(reason)) return true;
  // canSendHelper: the wake brings the helper back (by itself or by the user's loader); what
  // this build can send is beside the point while the console sleeps.
  return asleep && isAutoRecoverable(reason, message, { canSendHelper: true });
}

/** Failures a retry can't fix that are the console's (or its helper's), not the item's: the next
 *  upload to it would fail the same way. */
const CONSOLE_REASON_SUBSTRINGS = [
  "not_paired",
  "ava1_wrong_console",
  "ava1_no_identity",
  "ava1_failed",
  "helper_not_running",
  "tx_table_full",
] as const;

/** Failures worth a retry that are still the item's own: its source stopped or could not be read
 *  while the PS5 kept answering. */
const ITEM_RETRYABLE_REASONS = new Set(["source_read_failed", "tar_read_error", "ava1_stalled"]);

/**
 * Whether the queue goes on with the next upload after this one failed for good.
 *
 * It does when the fault was that item's: a missing or damaged source, a password, a name already
 * taken, a file too big for the drive, no room. A full drive is no reason to stop either: every
 * upload is measured against its own drive before anything is sent (ps5upload-ava1 space.rs), so
 * the ones that don't fit say so at once and a smaller one, or one for another drive, still goes.
 * It does not when the console can't be reached or won't take uploads: the rest would only fail
 * one by one.
 */
export function queueGoesOnAfter(
  err: unknown,
  reason: string | null | undefined,
  message: string | null | undefined,
): boolean {
  if (err instanceof PostUploadStepError) return true;
  const r = (reason ?? "").toLowerCase();
  if (ITEM_RETRYABLE_REASONS.has(r)) return true;
  if (CONSOLE_REASON_SUBSTRINGS.some((s) => r.includes(s)) || /^ava1_refused_\d+$/.test(r)) return false;
  // Stopped by hand from somewhere else (the task list, another device): not a fault to skip.
  if (!r && /^(transfer_)?cancelled$/i.test((message ?? "").trim())) return false;
  return !isAutoRecoverable(reason, message);
}
