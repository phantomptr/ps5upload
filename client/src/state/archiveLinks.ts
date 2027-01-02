/**
 * The engine's lists of download links (api/archiveLinks) as this window sees them: for the archive
 * card, and as rows in Activity (#1430), whoever added them. The engine works through a list; a row
 * does not outlive a reload (state/tasks), the next look finds the list again.
 *
 * One small question to the engine: every 15 s while the window is shown, every 2 s while a list is
 * being worked on. A list that only waits for the PS5 is not being worked on: that can last for days,
 * and nothing changes until the PS5 is back. A hidden window asks only while it has a row to finish.
 */
import { create } from "zustand";

import { archiveLinksApi, NoArchiveLinks, type ArchiveLinkList, type ArchiveUnit } from "../api/archiveLinks";
import { hostOf } from "../lib/addr";
import { missingRarVolume } from "../lib/humanizeError";
import { partsErrorText } from "../lib/pkgParts";
import { staticTranslator as tx, trStatic } from "../lib/trStatic";
import { isTerminal, useTaskStore, type Task, type TaskKind, type TaskProgress } from "./tasks";

export const IDLE_MS = 15_000;
export const RUN_MS = 2_000;

interface Store {
  lists: ArchiveLinkList[];
}

export const useArchiveLinksStore = create<Store>(() => ({ lists: [] }));

export function archiveListsOf(lists: readonly ArchiveLinkList[], host: string): ArchiveLinkList[] {
  const h = hostOf(host).toLowerCase();
  return lists.filter((l) => l.console === h);
}

/** Folders on the console a list still unpacks to or installs from. */
export function archiveListFolders(host: string): string[] {
  return archiveListsOf(useArchiveLinksStore.getState().lists, host)
    .flatMap((l) => l.units)
    .filter((u) => u.status === "waiting" || u.status === "running")
    .flatMap((u) => u.dest ?? []);
}

const PHASE = {
  unpack: () => trStatic("arcpkg.phase_unpacking", "Unpacking the packages to the PS5"),
  check: () => trStatic("arcpkg.phase_listing", "Reading the archive"),
};

/** Combined download progress across all files in the list that have reported a size. */
export function archiveListDownloadTotals(l: ArchiveLinkList): {
  doneBytes: number;
  knownTotalBytes: number;
  runningCount: number;
  doneCount: number;
  totalCount: number;
  allSizesKnown: boolean;
} {
  let doneBytes = 0;
  let knownTotalBytes = 0;
  let runningCount = 0;
  let doneCount = 0;
  let allSizesKnown = true;
  for (const k of l.links) {
    if (k.status === "running") runningCount += 1;
    if (k.status === "done") doneCount += 1;
    if (k.total > 0) {
      doneBytes += k.status === "done" ? k.total : Math.min(k.written, k.total);
      knownTotalBytes += k.total;
    } else {
      doneBytes += k.written;
      if (k.status === "waiting" || k.status === "running") allSizesKnown = false;
    }
  }
  return {
    doneBytes,
    knownTotalBytes,
    runningCount,
    doneCount,
    totalCount: l.links.length,
    allSizesKnown,
  };
}

/** What the list is at, in one line. */
export function archiveListDetail(l: ArchiveLinkList): string {
  if (l.state === "waiting_console")
    return trStatic("arcpkg.list.waiting", "Waiting for the PS5. It goes on once the helper runs there.");
  const running = l.links.filter((k) => k.status === "running");
  if (running.length > 1) {
    const done = l.links.filter((k) => k.status === "done").length;
    return tx(
      "arcpkg.links.progressConcurrent",
      { active: running.length, done, count: l.links.length },
      "Downloading {active} files in parallel ({done}/{count} done)…",
    );
  }
  const link = l.links.findIndex((k) => k.status === "running");
  if (link >= 0)
    return tx(
      "arcpkg.links.progress",
      { n: link + 1, count: l.links.length },
      "Downloading file {n} of {count} to this computer…",
    );
  const unit = l.units.find((u) => u.status === "running");
  if (unit?.stage === "unpack" || unit?.stage === "check") return PHASE[unit.stage]();
  const at = unit?.packages.findIndex((p) => p.status === "running" || p.status === "waiting") ?? -1;
  if (unit && at >= 0)
    return tx(
      "arcpkg.phase_installing",
      { index: at + 1, count: unit.packages.length, name: unit.packages[at].name },
      "Installing {index} of {count}: {name}",
    );
  return "";
}

/** What went wrong, for the page: what the helper said of a package in parts (`pkg_part_missing: …`)
 *  and a part of a RAR that is not there in the app's own words, anything else as the engine put it. */
export function archiveErrorText(error: string): string {
  const parts = partsErrorText(error);
  if (parts) return tx(parts.key, parts.vars, error);
  const volume = missingRarVolume(error);
  if (volume) return tx("err_rar_missing_volume", { file: volume }, error);
  if (error.includes("pkg_install_parts_unsupported"))
    return trStatic("fs_extract_free_old", "The helper on this PS5 is too old for this. Update the helper.");
  if (error.includes("pkg_install_already_installed"))
    return trStatic("cw_pkg_err_installed", "This game is installed already.");
  return error;
}

/** How long until the next look at the engine: soon only while a list is being worked on and the
 *  window is shown. One that waits for the PS5 goes on when the PS5 is back, whenever that is. */
export function nextLookMs(lists: readonly ArchiveLinkList[], hidden: boolean): number {
  const working = lists.some((l) => l.active && l.state !== "waiting_console");
  return working && !hidden ? RUN_MS : IDLE_MS;
}

/** Packages the PS5 accepted without confirming that they are installed. */
export function unconfirmedPackages(l: Pick<ArchiveLinkList, "units">): ArchiveUnit["packages"] {
  return l.units.flatMap((u) => u.packages.filter((p) => p.status === "unverified"));
}

/** Why it needs someone, for its ended row. */
function failureOf(l: ArchiveLinkList): string {
  if (l.state === "needs_password") return trStatic("queue_rar_password_required", "This archive needs a password.");
  if (l.code === "no_first_part")
    return trStatic(
      "arcpkg.noFirstPart",
      "The files were downloaded, but none of them is the first part of an archive (.zip, .7z, .rar or .part1.rar). Check the links.",
    );
  return archiveErrorText([...l.links, ...l.units].find((x) => x.error)?.error ?? "");
}

function kindOf(l: ArchiveLinkList): TaskKind {
  if (l.links.some((k) => k.status === "running" || k.status === "waiting")) return "download";
  const unit = l.units.find((u) => u.status === "running");
  if (unit?.stage === "install") return "pkg-install";
  if (unit) return "upload-archive";
  return "download";
}

function progressOf(l: ArchiveLinkList): TaskProgress | undefined {
  const totals = archiveListDownloadTotals(l);
  if (totals.runningCount > 1 && totals.knownTotalBytes > 0) {
    return { current: totals.doneBytes, total: totals.knownTotalBytes, unit: "bytes" };
  }
  const link = l.links.find((k) => k.status === "running");
  if (link?.total) return { current: link.written, total: link.total, unit: "bytes" };
  const unit = l.units.find((u) => u.status === "running" && u.stage === "unpack");
  if (unit?.total_bytes) return { current: unit.done_bytes, total: unit.total_bytes, unit: "bytes" };
  return undefined;
}

function rows(): Task[] {
  return useTaskStore.getState().tasks.filter((t) => t.control?.owner === "archive-download");
}

/** Brings the rows in line with the engine's lists. */
export function applyArchiveLists(lists: ArchiveLinkList[]): void {
  useArchiveLinksStore.setState({ lists });
  const store = useTaskStore.getState();
  const live = new Map(rows().flatMap((t) => (isTerminal(t.status) ? [] : [[t.payload.listId as string, t]])));
  for (const l of lists) {
    const row = live.get(l.id);
    live.delete(l.id);
    if (!l.active) {
      if (!row) continue;
      const bad = l.state === "failed" || l.state === "needs_password";
      // The engine is done with it, but the PS5 never confirmed a package: not "done".
      const open = l.state === "done" ? unconfirmedPackages(l) : [];
      const status = bad ? "failed" : l.state === "cancelled" ? "cancelled" : open.length > 0 ? "unverified" : "done";
      const detail = bad ? failureOf(l) : open.map((p) => (p.message ? `${p.name}: ${p.message}` : p.name)).join("\n");
      store.finishTask(row.id, status, { detail });
      continue;
    }
    // Named after the active archive (or first downloaded file), never the link: a link can carry a token.
    const runningUnit = l.units.find((u) => u.status === "running");
    const name = runningUnit?.name ?? l.links.find((k) => k.name)?.name ?? "…";
    const kind = kindOf(l);
    const change = {
      kind,
      label: tx("arcpkg.task", { name }, "Packages from {name}"),
      detail: archiveListDetail(l),
      progress: progressOf(l),
    };
    if (row) store.updateTask(row.id, change);
    else
      store.registerTask({
        origin: "pkg.archive-links",
        consoleId: l.console,
        status: "running",
        payload: { listId: l.id },
        control: { owner: "archive-download", listId: l.id },
        startedAgoMs: Math.max(0, Date.now() - l.added_at_ms),
        ...change,
      });
  }
  // Removed from another window, or another engine: how it ended is not known here.
  for (const row of live.values()) store.finishTask(row.id, "unverified");
}

let looking: Promise<void> | null = null;

/** One look at the engine, shared by everyone who asks meanwhile. A failure leaves all as it is. */
export function lookAtArchiveLists(): Promise<void> {
  looking ??= archiveLinksApi
    .lists()
    .then(applyArchiveLists, (e: unknown) => {
      if (e instanceof NoArchiveLinks) applyArchiveLists([]);
    })
    .finally(() => {
      looking = null;
    });
  return looking;
}

let wake: (() => void) | null = null;

/** Runs a command on a list, then looks at once. */
export async function changeArchiveLists(change: () => Promise<unknown>): Promise<void> {
  try {
    await change();
  } finally {
    // A look that was already under way may have an answer from before.
    await looking;
    await lookAtArchiveLists();
    wake?.();
  }
}

/** Starts the watch. Returns the stop. */
export function startArchiveLinksWatch(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const hidden = () => document.visibilityState === "hidden";
  const next = () => {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(() => void tick(), nextLookMs(useArchiveLinksStore.getState().lists, hidden()));
  };
  const tick = async () => {
    if (!hidden() || rows().some((t) => !isTerminal(t.status))) await lookAtArchiveLists();
    next();
  };
  const onVisible = () => {
    if (!hidden()) void tick();
  };
  wake = next;
  void tick();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
    if (wake === next) wake = null;
  };
}
