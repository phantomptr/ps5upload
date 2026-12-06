/**
 * When this console's installed titles may have changed (#1017): the Games list and the Library's
 * "Installed" tags read them again then, instead of only when the section opens. The helper says so
 * on the console's feed (titles.changed: an install ended, a game registered or unregistered); a
 * gap in the feed (resync) or the feed coming back live may have hidden one. While the feed is not
 * live, an install item of the queue turning done says it too.
 */
import { useEffect, useRef } from "react";
import type { Queue } from "../queue/queue";
import { consoleFeed, type ConsoleFeed, type FeedNotice } from "./feed";

/** Whether a feed notice means the installed titles may have changed. */
export function titlesMoved(n: FeedNotice): boolean {
  if ("resync" in n) return true;
  if ("mode" in n) return n.mode === "live";
  return n.events.some((e) => e.kind === "titles.changed");
}

/** Calls `reload` whenever the feed says the titles may have changed; returns the stop. */
export function onTitlesChanged(reload: () => void, feed: ConsoleFeed = consoleFeed()): () => void {
  return feed.subscribe((n) => {
    if (titlesMoved(n)) reload();
  });
}

/**
 * Follows the queue's finished installs: true when an install item is done now that was not done
 * the last time (never on the first look, which only learns what had ended before).
 */
export function doneInstallsTracker(): (q: Queue) => boolean {
  let seen: Set<number> | null = null;
  return (q) => {
    const done = q.items.filter((i) => i.kind === "install" && i.state === "done").map((i) => i.id);
    const before = seen;
    seen = new Set(done);
    return before !== null && done.some((id) => !before.has(id));
  };
}

/** Reload while mounted: on the feed's word, and when an install of `queue` (once loaded) is done. */
export function useTitlesReload(reload: () => void, queue: Queue, queueLoaded: boolean): void {
  const latest = useRef(reload);
  useEffect(() => {
    latest.current = reload;
  });
  useEffect(() => onTitlesChanged(() => latest.current()), []);
  const tracker = useRef<((q: Queue) => boolean) | null>(null);
  useEffect(() => {
    if (!queueLoaded) return;
    if (!tracker.current) tracker.current = doneInstallsTracker();
    if (tracker.current(queue)) latest.current();
  }, [queue, queueLoaded]);
}
