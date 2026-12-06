import { describe, expect, it, vi } from "vitest";
import type { Queue, QueueItem } from "../queue/queue";
import type { ConsoleFeed, FeedNotice } from "./feed";
import { doneInstallsTracker, onTitlesChanged, titlesMoved } from "./titles";

const ev = (kind: string): FeedNotice => ({ events: [{ seq: 1, at: 1, kind, data: {} }] });

function fakeFeed(): { feed: ConsoleFeed; send: (n: FeedNotice) => void; listeners: number } {
  const fns = new Set<(n: FeedNotice) => void>();
  const out = {
    feed: {
      subscribe(fn: (n: FeedNotice) => void) {
        fns.add(fn);
        return () => fns.delete(fn);
      },
      mode: () => "live" as const,
    },
    send: (n: FeedNotice) => fns.forEach((f) => f(n)),
    get listeners() {
      return fns.size;
    },
  };
  return out;
}

const inst = (id: number, state: QueueItem["state"]): QueueItem => ({
  id,
  kind: "install",
  state,
  step: 2,
  via: "stream",
  replace: false,
  src: `smb://nas/${id}.pkg`,
  dest: "",
  name: "",
  key: "",
  job: "",
  error: "",
  wait: "",
  elapsed_s: 0,
  bytes_done: 0,
  bytes_total: 0,
  cancel: false,
});
const q = (items: QueueItem[]): Queue => ({ paused: false, reason: "", items });

describe("installed titles follow the console (#1017)", () => {
  it("reads them again on titles.changed, a resync and the feed coming back live, and nothing else", () => {
    expect(titlesMoved(ev("titles.changed"))).toBe(true);
    expect(titlesMoved({ resync: true })).toBe(true);
    expect(titlesMoved({ mode: "live" })).toBe(true);
    expect(titlesMoved({ mode: "poll" })).toBe(false);
    expect(titlesMoved(ev("queue.changed"))).toBe(false);
    expect(titlesMoved(ev("lease.added"))).toBe(false);
  });

  it("an install ending on the console reloads the list while it is shown, and stops with it", () => {
    const f = fakeFeed();
    const reload = vi.fn();
    const stop = onTitlesChanged(reload, f.feed);
    f.send(ev("task.ended"));
    expect(reload).not.toHaveBeenCalled();
    f.send(ev("titles.changed"));
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
    expect(f.listeners).toBe(0);
    f.send(ev("titles.changed"));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("without the feed, an install item turning done says it too (never what had ended before)", () => {
    const moved = doneInstallsTracker();
    expect(moved(q([inst(1, "done"), inst(2, "running")]))).toBe(false); // the first look only learns
    expect(moved(q([inst(1, "done"), inst(2, "running")]))).toBe(false);
    expect(moved(q([inst(1, "done"), inst(2, "done")]))).toBe(true);
    expect(moved(q([inst(2, "done")]))).toBe(false); // cleared items are no news
    expect(moved(q([inst(2, "done"), inst(3, "failed")]))).toBe(false);
    expect(moved(q([inst(2, "done"), { ...inst(4, "done"), kind: "copy" }]))).toBe(false);
  });
});
