// lib/helperStoredCopies wired to the real console and engine (#540, #541).

import { pmOverview } from "../api/payloadManager";
import { bundledPayloadPath, fsListDir, fsReadPreview, helperReplaceCopy } from "../api/ps5";
import { getAppVersion } from "../lib/appVersion";
import {
  refreshStoredCopies,
  updateStoredCopies,
  type CopyDeps,
  type CopyResult,
  type ReplaceDeps,
} from "../lib/helperStoredCopies";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { isTauriEnv } from "../lib/tauriEnv";
import type { Translator } from "./lang";
import { pushNotification } from "./notifications";
import { decodeBase64Text } from "../lib/base64Text";
import { isBootCopy } from "../lib/helperAtBoot";

export const liveCopyDeps: CopyDeps = {
  pmOverview,
  listDir: (host, path) => fsListDir(host, path),
  readText: async (host, path) => decodeBase64Text((await fsReadPreview(host, path, 64 * 1024)).base64),
};

function liveReplaceDeps(keepPrevious = false): ReplaceDeps {
  // The desktop app replaces with the very file it just sent; the browser build has none,
  // and the engine uses its own bundled helper.
  let local: Promise<string | null> | null = null;
  const localPath = () =>
    (local ??= isTauriEnv() ? bundledPayloadPath().catch(() => null) : Promise.resolve(null));
  return {
    ...liveCopyDeps,
    replace: async (host, path) =>
      // "Load the helper at boot" keeps its own copy, with the previous one beside it
      // (lib/helperAtBoot): writing over it here would lose the copy to fall back to.
      isBootCopy(host, path) && !keepPrevious
        ? "unchanged"
        : helperReplaceCopy(host, path, await localPath(), keepPrevious),
  };
}

/** After a send the new helper answered: bring the copies `host` starts at boot up to this
 *  app's helper, in the background, and say what happened. Never throws. */
export async function updateHelperCopiesAfterSend(
  host: string,
  tr: Translator,
): Promise<CopyResult[]> {
  const version = await getAppVersion().catch(() => null);
  return refreshStoredCopies(host, liveReplaceDeps(), tr, version, (n) => {
    // Payload Manager can put its repo copy back, so the same copy is replaced on every
    // send: say it once per console and version, not each time.
    if (n.level === "success" && !firstUpdateNotice(host, version)) return;
    // The same failure after every send (the reconnect loop, the automatic update, a button) is
    // said once per run of the app, not each time.
    if (n.level === "warning" && !firstFailureNotice(host, `${version ?? ""}|${n.body}`)) return;
    pushNotification(n.level, n.title, { body: n.body });
  });
}

/** For a PS5 whose loader takes nothing from the network (#1335, #1353): the copies its autoloader
 *  starts are brought up to this app's helper through the one that runs, each with the old one kept
 *  beside it. Nothing that runs is replaced; the new helper starts when the PS5 restarts. */
export async function updateHelperForRestart(host: string): Promise<CopyResult[]> {
  return updateStoredCopies(host, liveReplaceDeps(true));
}

const failuresSaid = new Set<string>();

/** True the first time this failure is said for `host` in this run of the app. */
export function firstFailureNotice(host: string, what: string): boolean {
  const k = `${host.trim().toLowerCase()}|${what}`;
  if (failuresSaid.has(k)) return false;
  failuresSaid.add(k);
  return true;
}

const NOTIFIED_KEY = "ps5upload.helper_copies_notified";

/** True the first time `host` is told about `version`; remembers it. */
export function firstUpdateNotice(host: string, version: string | null): boolean {
  let seen: Record<string, string> = {};
  try {
    seen = JSON.parse(safeGetItem(NOTIFIED_KEY) ?? "{}") as Record<string, string>;
  } catch {
    // A damaged value: start over.
  }
  const v = version ?? "";
  if (seen[host] === v) return false;
  seen[host] = v;
  safeSetItem(NOTIFIED_KEY, JSON.stringify(seen));
  return true;
}
