// iOS: a file picked in the Files sheet is copied into the app's temporary Inbox folder
// (lib/pickPath.ts), and nothing ever removed it: a 40 GB game took 40 GB more, invisible in Files
// and out of the person's reach, until iOS purged it at a moment of its choosing. So:
// - at launch, everything there goes except what the queues still need: the console queue's
//   uploads and installs, and the Convert queue's games not built yet (nothing else can be in
//   use yet: a pick on a screen does not survive a restart, and the engine's jobs do not either);
// - a queued file goes once its item is done or removed.

import { invoke } from "../lib/invokeLogged";
import { isIOS } from "../lib/platform";
import { isTauriEnv } from "../lib/tauriEnv";
import { useConvertQueue, type ConvertItem } from "./convertQueue";
import { useUploadQueueStore, type QueueItem } from "./uploadQueue";

const IN_INBOX = /\/[^/]*-Inbox\//;

/** The file on this device a queue item reads. An install straight from this device keeps its
 *  package in `install.source`: its `sourcePath` is the install's key (`pc:<path>`), not a path,
 *  so going by that one deleted the package of every install still waiting. */
function fileOf(it: Pick<QueueItem, "sourcePath" | "install">): string {
  if (!it.install) return it.sourcePath;
  // Any other install reads a package on the console or a link: no file here.
  return it.install.via === "stream" ? it.install.source : "";
}

/** The picked copies the queue still needs. Exported for tests. */
export function inboxPathsNeeded(items: readonly Pick<QueueItem, "sourcePath" | "status" | "install">[]): Set<string> {
  return new Set(
    items
      .filter((it) => it.status !== "done")
      .map(fileOf)
      .filter((path) => IN_INBOX.test(path)),
  );
}

/** The picked copies not to delete while the app runs, whatever their row says: an install's row
 *  is done once the console took it, and the console may still be reading the package from this
 *  device. They go at the next launch, when nothing reads them any more. */
export function inboxPathsStillRead(items: readonly Pick<QueueItem, "sourcePath" | "install">[]): Set<string> {
  return new Set(
    items
      .filter((it) => it.install?.via === "stream")
      .map(fileOf)
      .filter((path) => IN_INBOX.test(path)),
  );
}

/** The picked copies the Convert queue still needs: the sources of the games not built yet (a
 *  failed one can be tried again; a built one's source is no longer read). */
export function inboxPathsToConvert(items: readonly Pick<ConvertItem, "source" | "status">[]): Set<string> {
  const waiting: ConvertItem["status"][] = ["pending", "running", "failed"];
  return new Set(
    items.filter((it) => waiting.includes(it.status) && IN_INBOX.test(it.source)).map((it) => it.source),
  );
}

/** Once, at start-up. Best effort: the worst outcome is what iOS would do anyway. */
export function installIosInbox(): void {
  if (!isIOS() || !isTauriEnv()) return;
  let swept = false;
  let needed = new Set<string>();
  const onChange = () => {
    const s = useUploadQueueStore.getState();
    // Before the queue is loaded its empty list means nothing.
    if (!s.loaded) return;
    // The Convert queue is read from storage as its store is made: always loaded here.
    const now = new Set([...inboxPathsNeeded(s.items), ...inboxPathsToConvert(useConvertQueue.getState().items)]);
    if (!swept) {
      swept = true;
      void invoke("ios_inbox_sweep", { keep: [...now] }).catch(() => {});
    }
    const stillRead = inboxPathsStillRead(s.items);
    for (const path of needed) {
      if (!now.has(path) && !stillRead.has(path)) void invoke("ios_inbox_release", { path }).catch(() => {});
    }
    needed = now;
  };
  useUploadQueueStore.subscribe(onChange);
  useConvertQueue.subscribe(onChange);
  onChange();
}
