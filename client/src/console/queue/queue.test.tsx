import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return { ...real, call: vi.fn() };
});

import { call } from "../api";
import { t } from "../strings";
import { addToQueue, applyProgress, cancelOnConsole, cancelQueued, installTaken, itemFor, keepNewer, linePosition, moveToTop, parseQueue, queueChanged, queueNow, rateId, setPaused, stopsOnConsole, watchQueue, type Queue, type QueueItem } from "./queue";
import { itemLine, queueActionError, QueueView, ROWS, shownRows } from "./QueueList";
import { ApiError } from "../api";
import { shareQueueKey, sheetActions, smbSheetActions } from "../files/Files";

const mockCall = vi.mocked(call);

const item = (over: Partial<QueueItem> = {}): QueueItem => ({
  id: 1,
  kind: "copy",
  state: "pending",
  step: 0,
  via: "",
  replace: false,
  src: "smb://nas/Games/A",
  dest: "/data/games/A",
  name: "A",
  key: "k:A",
  job: "",
  error: "",
  wait: "",
  elapsed_s: 0,
  bytes_done: 0,
  bytes_total: 0,
  cancel: false,
  ...over,
});

const queue = (items: QueueItem[], over: Partial<Queue> = {}): Queue => ({ paused: false, reason: "", items, ...over });

beforeEach(() => mockCall.mockReset());

describe("the console's queue (#982)", () => {
  it("reads the helper's answer, leaving out what is not an item", () => {
    const q = parseQueue({
      paused: true,
      reason: "interrupted_install",
      items: [{ id: 3, kind: "install", state: "running", step: 1, src: "/data/a.pkg", bytes_done: 5, bytes_total: 10, cancel: false }, { id: 0, kind: "copy" }, { id: 4, kind: "x", state: "pending", src: "y" }, null],
    });
    expect(q.paused).toBe(true);
    expect(q.reason).toBe("interrupted_install");
    expect(q.items).toHaveLength(1);
    expect(q.items[0]).toMatchObject({ id: 3, kind: "install", state: "running", step: 1, bytes_done: 5, name: "", wait: "" });
    expect(q.items[0].replace).toBe(false);
    expect(parseQueue({ items: [{ id: 5, kind: "install", state: "pending", src: "/data/b.pkg", replace: true }] }).items[0].replace).toBe(true);
    expect(parseQueue(null)).toEqual({ paused: false, reason: "", items: [] });
  });

  it("the feed's progress of the running job moves its item; a read a moment behind does not take it back (#1017)", () => {
    const job = "ab".repeat(16);
    const q = queue([item({ id: 1, kind: "install", state: "running", job, bytes_done: 100, bytes_total: 1000 }), item({ id: 2 })]);
    const news = (data: Record<string, unknown>) => ({ events: [{ seq: 1, at: 0, kind: "task.progress", data }] });
    const moved = applyProgress(q, news({ id: job.toUpperCase(), bytes_done: 400, bytes_total: 1000 }));
    expect(moved.items.map((i) => i.bytes_done)).toEqual([400, 0]);
    // Another job, an older count, other news: the same queue, nothing drawn again.
    expect(applyProgress(moved, news({ id: "cd".repeat(16), bytes_done: 900 }))).toBe(moved);
    expect(applyProgress(moved, news({ id: job, bytes_done: 300 }))).toBe(moved);
    expect(applyProgress(moved, { resync: true })).toBe(moved);
    const read = queue([item({ id: 1, kind: "install", state: "running", job, bytes_done: 350, bytes_total: 1000 }), item({ id: 2 })]);
    expect(keepNewer(moved, read).items[0].bytes_done).toBe(400);
    // The next step's job counts from its own start.
    expect(keepNewer(moved, queue([item({ id: 1, state: "running", job: "ef".repeat(16), bytes_done: 5 })])).items[0].bytes_done).toBe(5);
    // Tasks keeps the same job's speed under its id.
    expect(rateId(q.items[0])).toBe(job);
    expect(rateId(item({ id: 7 }))).toBe("q:7");
  });

  it("keeps the queue it has while the helper says only the running item moved (#1388)", () => {
    const raw = (over: object) => ({ rev: 9, paused: false, items: [], ...over });
    const run = { id: 2, kind: "install", state: "running", src: "/data/b.pkg", bytes_done: 1, bytes_total: 9 };
    const wait = { id: 3, kind: "install", state: "pending", src: "/data/c.pkg" };
    const had = parseQueue(raw({ items: [run, wait] }));
    expect(had.rev).toBe(9);
    const next = parseQueue(raw({ same: true, items: [{ ...run, bytes_done: 5 }] }), had);
    expect(next.items.map((i) => [i.id, i.bytes_done])).toEqual([[2, 5], [3, 0]]);
    // Another state, or an answer for a queue this page never had: what it brings is all there is.
    expect(parseQueue(raw({ rev: 10, items: [wait] }), had).items.map((i) => i.id)).toEqual([3]);
    expect(parseQueue(raw({ rev: 10, same: true, items: [run] }), had).items.map((i) => i.id)).toEqual([2]);
  });

  it("shows a long queue around what runs, and says how many more there are (#1388)", () => {
    const many = Array.from({ length: 246 }, (_, n) =>
      item({ id: n + 1, kind: "install", state: n < 100 ? "done" : n === 100 ? "running" : "pending", key: `k:${n}` }));
    const { rows, before, after } = shownRows(many);
    expect(rows).toHaveLength(ROWS);
    expect(rows.some((i) => i.id === 101)).toBe(true);
    expect(before + rows.length + after).toBe(246);
    const html = renderToStaticMarkup(<QueueView q={queue(many)} onError={() => {}} />);
    expect(html.match(/data-queue-item/g)).toHaveLength(ROWS);
    expect(html).toContain("data-queue-before");
    expect(html).toContain("data-queue-after");
    // All of them ended: the newest ones. A short queue: all.
    expect(shownRows(many.map((i) => ({ ...i, state: "done" as const }))).after).toBe(0);
    expect(shownRows(many.slice(0, 5)).rows).toHaveLength(5);
  });

  it("finds a game's own item, an unfinished one before an old one", () => {
    const q = queue([item({ id: 1, key: "k:A", state: "failed" }), item({ id: 2, key: "k:B", state: "running" }), item({ id: 3, key: "k:A" })]);
    expect(itemFor(q, "k:A")?.id).toBe(3);
    expect(itemFor(q, "k:B")?.id).toBe(2);
    expect(itemFor(q, "k:C")).toBeNull();
    expect(linePosition(q, 3)).toBe(1);
    expect(linePosition(q, 2)).toBe(0);
  });

  it("says what each item is doing", () => {
    const q = queue([item({ id: 1, state: "running", bytes_done: 50, bytes_total: 200 }), item({ id: 2 }), item({ id: 3, wait: "pkg_install_busy" })]);
    expect(itemLine(q, q.items[0])).toContain(t("cw_queue_copying"));
    expect(itemLine(q, q.items[0])).toContain(t("cw_home_percent", { n: 25 }));
    expect(itemLine(q, q.items[1])).toBe(t("cw_queue_position", { n: 1 }));
    expect(itemLine(q, q.items[2])).toBe(t("cw_queue_wait_install"));
    const install = item({ kind: "install", state: "running", step: 0, src: "smb://nas/a.pkg" });
    expect(itemLine(queue([install]), install)).toBe(t("cw_queue_staging"));
    expect(itemLine(queue([{ ...install, step: 1 }]), { ...install, step: 1 })).toBe(t("cw_queue_installing"));
    const streamed = { ...install, step: 2 };
    expect(itemLine(queue([streamed]), streamed)).toBe(t("cw_queue_streaming"));
    const usb = item({ kind: "install", state: "running", step: 0, src: "/mnt/usb0/games/a.pkg" });
    expect(itemLine(queue([usb]), usb)).toBe(t("cw_queue_streaming_drive"));
    const ext = { ...usb, src: "/mnt/ext1/a.pkg" };
    expect(itemLine(queue([ext]), ext)).toBe(t("cw_queue_streaming_drive"));
    const internal = { ...usb, src: "/data/a.pkg" };
    expect(itemLine(queue([internal]), internal)).toBe(t("cw_queue_installing"));
    expect(itemLine(queue([]), item({ state: "failed", error: "interrupted" }))).toBe(t("cw_queue_failed", { why: t("cw_queue_err_interrupted") }));
    expect(itemLine(queue([]), item({ state: "cancelled" }))).toBe(t("cw_queue_cancelled"));
  });

  it("shows the running item with its speed line, Cancel; the waiting ones with Move to top and Remove; Clear finished", () => {
    const q = queue([
      item({ id: 1, state: "done", name: "Old" }),
      item({ id: 2, state: "running", job: "smb:x", elapsed_s: 90, bytes_done: 1, bytes_total: 4, name: "Now" }),
      item({ id: 3, name: "Next" }),
      item({ id: 4, name: "Later" }),
    ]);
    const h = renderToStaticMarkup(<QueueView q={q} onError={vi.fn()} />);
    expect(h).toContain(t("cw_queue_title"));
    expect(h).toContain(t("cw_rate_elapsed", { time: "1m 30s" }));
    expect(h).toContain(t("cw_home_cancel_task"));
    // only the second in line can move to the top
    expect(h.split('data-action="queue-top"').length - 1).toBe(1);
    expect(h.split('data-action="queue-cancel"').length - 1).toBe(3);
    expect(h).toContain(t("cw_queue_clear"));
    expect(h).toContain(t("cw_queue_pause"));
    expect(renderToStaticMarkup(<QueueView q={queue([])} onError={vi.fn()} />)).toBe("");
  });

  it("#1140: reads an install's name from a share and why it could not be used; a finished one says so", () => {
    const raw = { id: 6, kind: "install", state: "done", src: "smb://nas/a.pkg", rename: "Astro Bot", note: "the share stopped answering" };
    const q = parseQueue({ items: [raw, { id: 7, kind: "install", state: "done", src: "smb://nas/b.pkg" }] });
    expect(q.items[0]).toMatchObject({ rename: "Astro Bot", note: "the share stopped answering" });
    expect(q.items[1]).toMatchObject({ rename: "", note: "" });
    const h = renderToStaticMarkup(<QueueView q={q} onError={vi.fn()} />).replace(/&#x27;/g, "'");
    expect(h).toContain(t("cw_pkg_name_kept", { reason: "the share stopped answering" }));
    expect(h.split("data-queue-note").length - 1).toBe(1);
  });

  it("a queue paused by a restart during an install says so and offers Resume", () => {
    const h = renderToStaticMarkup(<QueueView q={queue([item()], { paused: true, reason: "interrupted_install" })} onError={vi.fn()} />);
    expect(h).toContain(t("cw_queue_paused_interrupted"));
    expect(h).toContain(t("cw_queue_resume"));
    expect(h).not.toContain(t("cw_queue_pause") + "<");
  });

  it("Files offers Add to queue for a package and for what is on a share", () => {
    const pkg = { name: "g.pkg", kind: "file" as const, size: 10, mtime: 0 };
    expect(sheetActions(["g.pkg"], [pkg] as never, null)).toContain("queue");
    expect(sheetActions(["a.txt"], [{ ...pkg, name: "a.txt" }] as never, null)).not.toContain("queue");
    expect(smbSheetActions()).toContain("queue");
  });

  it("#1001: Files offers Install for a package on a share, and for nothing else there", () => {
    const pkg = { name: "update.pkg", kind: "file" as const, size: 10, mtime: 0 };
    const entries = [pkg, { ...pkg, name: "notes.txt" }, { ...pkg, name: "folder.pkg", kind: "dir" as const }] as never;
    expect(smbSheetActions(["update.pkg"], entries)).toEqual(["install", "clipcopy", "copy", "queue"]);
    expect(smbSheetActions(["notes.txt"], entries)).toEqual(["clipcopy", "copy", "queue"]);
    expect(smbSheetActions(["folder.pkg"], entries)).not.toContain("install");
    // a selection of several is copied, never installed in one press
    expect(smbSheetActions(["update.pkg", "notes.txt"], entries)).not.toContain("install");
    // the queue item carries the key Games gives that package, so its page shows this install
    expect(shareQueueKey("smb://3fa2c1d0/Games/PS5/backport (5.xx to 10.xx)/update.pkg")).toBe("3fa2c1d0:Games/PS5/backport (5.xx to 10.xx)/update.pkg");
    expect(shareQueueKey("/data/update.pkg")).toBeUndefined();
  });

  it("calls the helper's routes", async () => {
    mockCall.mockResolvedValue({ id: 9 });
    await expect(addToQueue({ kind: "install", src: "/data/a.pkg", name: "a" })).resolves.toBe(9);
    expect(mockCall).toHaveBeenCalledWith("/api/queue/add", { kind: "install", src: "/data/a.pkg", name: "a" });
    await addToQueue({ kind: "install", src: "/data/a.pkg", name: "a", replace: true });
    expect(mockCall).toHaveBeenLastCalledWith("/api/queue/add", { kind: "install", src: "/data/a.pkg", name: "a", replace: true });
    await addToQueue({ kind: "install", src: "smb://nas/a.pkg", name: "a", rename: "Astro Bot", rename_all: true });
    expect(mockCall).toHaveBeenLastCalledWith("/api/queue/add", { kind: "install", src: "smb://nas/a.pkg", name: "a", rename: "Astro Bot", rename_all: true });
    mockCall.mockResolvedValue({});
    await cancelQueued(9);
    await moveToTop(9);
    await setPaused(true);
    expect(mockCall.mock.calls.map((c) => c[0])).toEqual(["/api/queue/add", "/api/queue/add", "/api/queue/add", "/api/queue/cancel", "/api/queue/top", "/api/queue/pause"]);
  });

  it("a read that answers late never puts the old queue back after Cancel", async () => {
    // the page hidden: no timers, only the reads this test asks for
    vi.stubGlobal("document", { hidden: true, addEventListener: () => {}, removeEventListener: () => {} });
    const answers: Array<(v: unknown) => void> = [];
    mockCall.mockImplementation(((path: string) =>
      path === "/api/queue" ? new Promise((res) => answers.push(res)) : Promise.resolve({})) as never);
    const flush = () => new Promise((r) => setTimeout(r, 0));
    const running = { items: [{ id: 1, kind: "copy", state: "running", src: "smb://nas/A" }] };
    let changes = 0;
    const stop = watchQueue(() => changes++);
    try {
      answers[0](running);
      await flush();
      expect(queueNow().items.map((i) => i.id)).toEqual([1]);
      queueChanged(); // the poll's read, still on its way...
      await cancelQueued(1); // ...when Cancel reads again
      expect(answers).toHaveLength(3);
      answers[2]({ items: [] }); // the read after Cancel answers first
      await flush();
      expect(queueNow().items).toHaveLength(0);
      const seen = changes;
      answers[1](running); // the older read answers last: dropped
      await flush();
      expect(queueNow().items).toHaveLength(0);
      expect(changes).toBe(seen);
      queueChanged(); // the next read is shown as usual
      answers[3](running);
      await flush();
      expect(queueNow().items.map((i) => i.id)).toEqual([1]);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });
});

describe("an install the PS5 has taken (#1017)", () => {
  it("offers no Stop once the console installs it, and says so in one line", () => {
    const stream = item({ id: 3, kind: "install", state: "running", step: 2, via: "stream", src: "smb://nas/A.pkg", job: "a".repeat(32) });
    const staged = item({ id: 4, kind: "install", state: "running", step: 1, via: "copy", src: "smb://nas/B.pkg", job: "b".repeat(32) });
    const copyingIn = item({ id: 5, kind: "install", state: "running", step: 0, via: "copy", src: "smb://nas/C.pkg", job: "smb:9" });
    const between = item({ id: 6, kind: "install", state: "running", step: 1, src: "/data/pkg/D.pkg", job: "" });
    expect([stream, staged, copyingIn, between].map(installTaken)).toEqual([true, true, false, false]);
    expect(installTaken(item({ state: "running", step: 1, job: "smb:1" }))).toBe(false); // a copy
    for (const i of [stream, staged]) {
      const h = renderToStaticMarkup(<QueueView q={queue([i])} onError={vi.fn()} />);
      expect(h).not.toContain('data-action="queue-cancel"');
      expect(h).toContain(t("cw_queue_install_unstoppable").replace(/'/g, "&#x27;"));
    }
    const h = renderToStaticMarkup(<QueueView q={queue([copyingIn])} onError={vi.fn()} />);
    expect(h).toContain('data-action="queue-cancel"');
    expect(h).not.toContain("data-queue-unstoppable");
  });

  it("a Stop that meets the helper's refusal says the same line, not an error code", () => {
    expect(queueActionError(new ApiError(409, "install_unstoppable"))).toBe(t("cw_queue_install_unstoppable"));
  });

  it("offers Stop (cancel on the PS5) only when the helper says it can", () => {
    expect(parseQueue({ console_stop: true, items: [] }).consoleStop).toBe(true);
    expect(parseQueue({ items: [] }).consoleStop).toBe(false);
    const taken = item({ id: 3, kind: "install", state: "running", step: 1, src: "/data/pkg/A.pkg", job: "a".repeat(32) });
    expect(stopsOnConsole(queue([taken], { consoleStop: true }), taken)).toBe(true);
    expect(stopsOnConsole(queue([taken]), taken)).toBe(false);
    expect(stopsOnConsole(queue([taken], { consoleStop: true }), { ...taken, cancel: true })).toBe(false);
    const copyingIn = item({ id: 5, kind: "install", state: "running", step: 0, src: "smb://nas/C.pkg", job: "smb:9" });
    expect(stopsOnConsole(queue([copyingIn], { consoleStop: true }), copyingIn)).toBe(false);
    const on = renderToStaticMarkup(<QueueView q={queue([taken], { consoleStop: true })} onError={vi.fn()} />);
    expect(on).toContain('data-action="queue-console-stop"');
    expect(on).not.toContain('data-action="queue-cancel"');
    expect(on).not.toContain("data-queue-unstoppable");
    const off = renderToStaticMarkup(<QueueView q={queue([taken])} onError={vi.fn()} />);
    expect(off).not.toContain('data-action="queue-console-stop"');
  });

  it("asks the helper to cancel on the console, and says so when the PS5 refused", async () => {
    mockCall.mockResolvedValueOnce({ console_cancelled: true });
    await cancelOnConsole(3);
    expect(mockCall).toHaveBeenCalledWith("/api/queue/cancel", { id: 3, console: true });
    expect(queueActionError(new ApiError(409, "console_cancel_failed"))).toBe(t("cw_queue_console_stop_failed"));
  });
});

describe("queue action errors", () => {
  it("says nothing when the item ended or started before the press arrived, and clears with the next action", () => {
    // Remove pressed twice: the second finds it ended. Move to top on one that just started.
    expect(queueActionError(new ApiError(409, "ended"))).toBeNull();
    expect(queueActionError(new ApiError(409, "not_pending"))).toBeNull();
    expect(queueActionError(new ApiError(404, "unknown_item"))).toBeNull();
    // the next action starts with no line
    expect(queueActionError(null)).toBeNull();
    // a real failure is still said
    expect(queueActionError(new ApiError(500, "io_error"))).toBeTruthy();
  });
});
