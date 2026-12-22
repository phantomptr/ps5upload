import {
  invoke as rawInvoke,
  type InvokeArgs,
  type InvokeOptions,
} from "@tauri-apps/api/core";

import { logEnabled } from "../state/diagSettings";
import { log } from "../state/logs";
import { isTauriEnv } from "./tauriEnv";
import { browserInvoke } from "./browserInvoke";
import { engineIsOnThisDevice } from "../state/engine";
import { observeInvokeOutcome } from "./invokeLogDedup";
import { hostFromArgs, reportIfNotPaired } from "./consoleSession";

/** The in-app file browser's commands. Against a remote engine they must list
 *  that engine's filesystem — the paths are handed to it — not this device's. */
const ENGINE_HOST_FS_COMMANDS = new Set([
  "local_list_dir",
  "local_storage_roots",
  "storage_access_granted",
  "request_storage_access",
]);

/** The scan for PS5s. Against a remote engine it runs there: the engine is what reaches the
 *  consoles it finds, and this device's own network may not be the engine's (#907). */
const ENGINE_NETWORK_COMMANDS = new Set(["discover_ps5"]);

/** Whether `cmd` goes to the engine over HTTP rather than to this app's native side. */
export function goesToEngine(cmd: string): boolean {
  if (!isTauriEnv()) return true;
  return (ENGINE_HOST_FS_COMMANDS.has(cmd) || ENGINE_NETWORK_COMMANDS.has(cmd)) && !engineIsOnThisDevice();
}

/** A look for a folder or file that isn't there (autoload folders on every drive, a log a feature
 *  never wrote): an answer, not a failure. As warnings they were most of a Bug Report's lines. */
export function isAbsence(cmd: string, msg: string): boolean {
  return (
    (cmd === "ps5_list_dir" && /fs_list_dir_opendir_errno_2\b/.test(msg)) ||
    (cmd === "fs_read_preview" && /\bfs_read_stat_failed\b/.test(msg))
  );
}

/**
 * Drop-in replacement for Tauri's `invoke` that leaves a log breadcrumb for
 * every command. This is the single highest-leverage logging change in the
 * app: swapping the import in `api/ps5.ts` instruments *every* PS5/Tauri
 * command at once, so a bug report captures:
 *
 *   - at `trace`: one line per command (the full call breadcrumb a
 *     "set level to trace, then reproduce" session needs — previously there
 *     were zero trace calls, so trace mode surfaced nothing), and
 *   - at `warn` (always recorded at the default level): every command that
 *     REJECTS, with the command name + error. Command failures used to be
 *     visible only in the caller's UI state and vanished on a crash.
 *
 * IMPORTANT: never route the persistent-log sink's own `diag_log_append`
 * command through here — that would recurse (logging triggers a flush which
 * invokes the command which logs …). `state/logs.ts` deliberately keeps the
 * raw `invoke`.
 *
 * In a browser (non-Tauri) environment, Tauri IPC is unavailable. This
 * function delegates to `browserInvoke` instead, which translates each
 * command into an HTTP `fetch()` against the engine origin.
 */
export async function invoke<T>(
  cmd: string,
  args?: InvokeArgs,
  options?: InvokeOptions,
): Promise<T> {
  try {
    let result: T;
    if (goesToEngine(cmd)) {
      // Browser path — translate IPC → HTTP fetch. Also taken by the desktop
      // app for the in-app file browser when its engine is remote: the paths
      // it picks are for the engine to open, so list the ENGINE's disk. And
      // for the PS5 scan, so what it finds is what the engine can reach.
      // `options` (Tauri Channel / transferable) has no browser equivalent;
      // commands that use it are native-only and already gated by isTauriEnv()
      // at their call sites, so they will reach BrowserUnsupportedError before
      // options would matter.
      result = await browserInvoke<T>(
        cmd,
        (args ?? {}) as Record<string, any>,
      );
    } else {
      // Tauri path — forward only the args we were given; passing a trailing
      // `undefined` options arg would change the observable call shape.
      result =
        options === undefined
          ? await rawInvoke<T>(cmd, args)
          : await rawInvoke<T>(cmd, args, options);
    }
    // Cheap, name-only at trace — the value/args could be large (manifests,
    // file lists), and the point of the breadcrumb is the sequence of calls. Only when someone
    // asked for trace, and never for reading the log itself: that would write a line per second
    // about the line it just read.
    if (cmd !== "engine_logs_tail" && logEnabled("trace", "cmd")) log.trace("cmd", cmd);
    const recovered = observeInvokeOutcome(cmd, undefined, Date.now());
    if (recovered.kind === "recovered") {
      log.warn(
        "cmd",
        `${cmd} recovered after ${recovered.suppressed} more failure(s)`,
      );
    }
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Collapse a run of identical failures. An unreachable console fails the
    // same poll every few seconds forever; one report carried 63 identical
    // process_list_get lines out of 100 warnings, burying the outage they
    // were all describing. First one speaks, repeats stay quiet, a reminder
    // proves it is ongoing, and the success path announces recovery.
    if (isAbsence(cmd, msg)) {
      log.debug("cmd", `${cmd}: ${msg}`);
      throw e;
    }
    const action = observeInvokeOutcome(cmd, msg, Date.now());
    if (action.kind === "warn") {
      log.warn(
        "cmd",
        action.suppressed > 0
          ? `${cmd} failed: ${msg} — still failing, ${action.suppressed} identical repeat(s) not logged`
          : `${cmd} failed: ${msg}`,
      );
    }
    // A console that has not accepted this app: the pairing dialog opens (once).
    const host = hostFromArgs(args);
    reportIfNotPaired(msg, host);
    throw e;
  }
}
