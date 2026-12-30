import { create } from "zustand";

import type { RarPackage } from "../api/links";
import { jobCancel } from "../api/ps5";
import { hostOf } from "../lib/addr";
import { staticTranslator as tx, trStatic } from "../lib/trStatic";
import { isAndroid } from "../lib/platform";
import { isTauriEnv } from "../lib/tauriEnv";
import type { RarPasswordProblem } from "../lib/rarPassword";
import { useTaskStore } from "./tasks";
import type { QueueItem } from "./uploadQueue";
import {
  archiveKindOf,
  findArchiveLeftovers,
  installRarPackages,
  planArchiveTarget,
  removeConsoleFolder,
  type ArchiveLeftover,
  type ArchiveTarget,
  isArchiveFirstVolume,
  listRarPackages,
  packagesForRun,
  type RarInstallResult,
  type RarPhase,
} from "./rarPackages";

/**
 * "Install the packages inside an archive", kept outside the Install screen.
 *
 * The chosen archive, what it holds, the unpack's progress and the outcome used to be the
 * card's own state: leaving the screen long enough dropped them while the unpack and the
 * installs carried on unseen. Here they belong to the console, so the card shows the same
 * run whenever it is looked at.
 */
export interface ArchiveInstallState {
  archive: string;
  /** null until listed (or while a password is needed). */
  packages: RarPackage[] | null;
  /** "Choose files" (#969): the ticked packages (paths inside the archive); null = all. */
  chosen?: string[] | null;
  /** Where the packages will be unpacked and whether they fit; null until worked out. */
  target: ArchiveTarget | null;
  password: string | null;
  passwordProblem: RarPasswordProblem | null;
  inspecting: boolean;
  /** The archive's parts are being downloaded from links: which part, and how far. */
  downloading: {
    index: number;
    count: number;
    written: number;
    total: number;
    stopRequested: boolean;
  } | null;
  /** Where the downloaded parts are on this computer (so the user can find or delete them). */
  downloaded: string[];
  busy: boolean;
  phase: RarPhase | null;
  result: RarInstallResult | null;
  /** The unpack's engine job while it runs (what Stop cancels). */
  unpackJob?: string | null;
  stopRequested?: boolean;
  /** An unpack whose status could no longer be read: it may still be writing to `dest`. */
  lostUnpackJob?: { job: string; dest: string } | null;
  /** A raw error, or `not_first` / `not_archive` / `no_first_part` / `rar_needs_desktop` for those the screen
   *  words itself. */
  error: string | null;
}

/** Folders earlier runs left on a console (failed or interrupted), for the card's
 *  "Remove" line. */
export interface ArchiveLeftoverState {
  items: ArchiveLeftover[];
  scanning: boolean;
  removing: boolean;
  /** The last removal's failure, raw. */
  error: string | null;
}

interface Store {
  byHost: Record<string, ArchiveInstallState>;
  leftoversByHost: Record<string, ArchiveLeftoverState>;
}

export const useArchiveInstallStore = create<Store>(() => ({
  byHost: {},
  leftoversByHost: {},
}));

export function archiveInstallFor(
  s: Store,
  host: string,
): ArchiveInstallState | null {
  return s.byHost[hostOf(host)] ?? null;
}

function put(host: string, patch: Partial<ArchiveInstallState>) {
  const key = hostOf(host);
  useArchiveInstallStore.setState((s) => {
    const cur = s.byHost[key];
    if (!cur) return s;
    return { byHost: { ...s.byHost, [key]: { ...cur, ...patch } } };
  });
}

const fresh = (archive: string): ArchiveInstallState => ({
  archive,
  packages: null,
  chosen: null,
  target: null,
  password: null,
  passwordProblem: null,
  inspecting: false,
  downloading: null,
  downloaded: [],
  busy: false,
  phase: null,
  result: null,
  error: null,
});

async function inspect(host: string, path: string, password: string | null) {
  put(host, { inspecting: true, error: null, result: null });
  const r = await listRarPackages(path, password);
  // The user chose another archive (or cleared) while this one was being read.
  if (
    archiveInstallFor(useArchiveInstallStore.getState(), host)?.archive !== path
  )
    return;
  if (r.password) {
    put(host, {
      inspecting: false,
      passwordProblem: r.password,
      packages: null,
    });
    return;
  }
  if (r.error) {
    put(host, {
      inspecting: false,
      passwordProblem: null,
      packages: null,
      error: r.error,
    });
    return;
  }
  put(host, {
    inspecting: false,
    passwordProblem: null,
    packages: r.packages,
    chosen: null,
    target: null,
  });
  if (r.packages.length > 0) await planTarget(host);
}

/** Works out (again) where the chosen archive's packages go and whether they fit. */
export async function planTarget(host: string): Promise<void> {
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (!cur?.packages?.length) return;
  const archive = cur.archive;
  const chosen = cur.chosen;
  const { packages } = packagesForRun(cur.packages, chosen);
  let target: ArchiveTarget | null;
  try {
    target = await planArchiveTarget(host, archive, packages);
  } catch {
    target = null; // unknown: the run checks again before it sends anything
  }
  // Another archive, or another choice of files since (two ticks in quick succession can answer
  // out of order): that one's plan is the one to show.
  const now = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (now?.archive !== archive || now.chosen !== chosen) return;
  put(host, { target });
}

/** "Choose files" (#969): only `paths` of the listed packages are installed (null = all of
 *  them). Not while a run is going. The space check is worked out again for the choice. */
export async function chooseArchivePackages(host: string, paths: string[] | null): Promise<void> {
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (!cur?.packages || cur.busy) return;
  const all = paths === null || cur.packages.every((p) => paths.includes(p.path));
  put(host, { chosen: all ? null : [...paths] });
  await planTarget(host);
}

/** The user picked `path`: remember it for this console and read what it holds. */
export async function chooseArchive(host: string, path: string): Promise<void> {
  const key = hostOf(host);
  const held = archiveInstallFor(useArchiveInstallStore.getState(), host);
  // Not over a run or a download of parts that is still going (its own last step, opening
  // the first part, arrives here with `downloading` already at its last part).
  if (held?.busy) return;
  const state = fresh(path);
  const set = (s: ArchiveInstallState) =>
    useArchiveInstallStore.setState((st) => ({
      byHost: { ...st.byHost, [key]: s },
    }));
  if (archiveKindOf(path) === null)
    return set({ ...state, error: "not_archive" });
  // The Android engine has no RAR reader: say so here, before anything is read.
  if (archiveKindOf(path) === "rar" && isAndroid() && isTauriEnv())
    return set({ ...state, error: "rar_needs_desktop" });
  if (!isArchiveFirstVolume(path)) return set({ ...state, error: "not_first" });
  set(state);
  await inspect(host, path, null);
}

export async function submitArchivePassword(
  host: string,
  password: string,
): Promise<void> {
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (!cur || cur.busy) return;
  put(host, { password });
  await inspect(host, cur.archive, password);
}

/** The Tasks line for a phase. */
function phaseDetail(p: RarPhase): string {
  switch (p.phase) {
    case "listing":
      return trStatic("arcpkg.phase_listing", "Reading the archive");
    case "unpacking":
      return trStatic("arcpkg.phase_unpacking", "Unpacking the packages to the PS5");
    case "reading":
      return tx("arcpkg.phase_reading", { index: p.index, count: p.count }, "Checking package {index} of {count}");
    case "installing":
      return tx(
        "arcpkg.phase_installing",
        { index: p.index, count: p.count, name: p.name },
        "Installing {index} of {count}: {name}",
      );
  }
}

/** Stops the unpack of a run on `host`. What already reached the console stays in its folder. */
export async function stopArchiveUnpack(
  host: string,
  cancel: (jobId: string) => Promise<void> = jobCancel,
): Promise<void> {
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (!cur?.unpackJob) return;
  put(host, { stopRequested: true });
  await cancel(cur.unpackJob).catch(() => {});
}

/** Unpacks the chosen archive's packages to the console and installs each. Resolves when the
 *  run ends; a run already going is left alone. */
export async function runArchiveInstall(host: string): Promise<void> {
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (!cur || cur.busy) return;
  // Leftover folders are being deleted: one of them may be this run's.
  if (archiveLeftoversFor(useArchiveInstallStore.getState(), host)?.removing) return;
  put(host, {
    busy: true,
    result: null,
    error: null,
    phase: { phase: "listing" },
  });
  // In Tasks as well, so the run is visible (and its end is told) from any screen.
  const name = cur.archive.replace(/\\/g, "/").split("/").pop() ?? cur.archive;
  const tasks = useTaskStore.getState();
  const taskId = tasks.registerTask({
    kind: "upload-archive",
    origin: "pkg.archive",
    label: tx("arcpkg.task", { name }, "Packages from {name}"),
    consoleId: host,
    status: "running",
  });
  try {
    const r = await installRarPackages({
      host,
      archivePath: cur.archive,
      password: cur.password,
      only: cur.chosen ?? null,
      onUnpackJob: (unpackJob) => put(host, { unpackJob }),
      onPhase: (phase) => {
        put(host, { phase });
        useTaskStore.getState().updateTask(taskId, {
          detail: phaseDetail(phase),
          ...(phase.phase === "unpacking" && phase.total > 0
            ? {
                progress: {
                  current: phase.sent,
                  total: phase.total,
                  unit: "bytes" as const,
                },
              }
            : {}),
        });
      },
    });
    const stopped = archiveInstallFor(useArchiveInstallStore.getState(), host)?.stopRequested === true;
    put(host, {
      result: r,
      // Its status could not be read any more, so it may still be writing there.
      lostUnpackJob: r.lostJob ? { job: r.lostJob, dest: r.dest } : null,
      ...(r.password ? { passwordProblem: r.password } : {}),
      ...(r.space ? { target: { dest: r.dest, already: 0, space: r.space } } : {}),
    });
    useTaskStore
      .getState()
      .finishTask(taskId, r.ok ? "done" : stopped ? "cancelled" : "failed", { detail: r.message });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    put(host, { error: message });
    useTaskStore.getState().finishTask(taskId, "failed", { detail: message });
  } finally {
    put(host, { busy: false, phase: null, unpackJob: null, stopRequested: false });
  }
}

// ── Folders left by earlier runs ────────────────────────────────────────────────────────

function putLeftovers(host: string, patch: Partial<ArchiveLeftoverState>) {
  const key = hostOf(host);
  useArchiveInstallStore.setState((s) => {
    const cur = s.leftoversByHost[key] ?? {
      items: [],
      scanning: false,
      removing: false,
      error: null,
    };
    return {
      leftoversByHost: { ...s.leftoversByHost, [key]: { ...cur, ...patch } },
    };
  });
}

export function archiveLeftoversFor(
  s: Store,
  host: string,
): ArchiveLeftoverState | null {
  return s.leftoversByHost[hostOf(host)] ?? null;
}

/** Console files that waiting or running installs on `host` still read. */
export function queuedInstallPaths(
  items: readonly QueueItem[],
  host: string,
): string[] {
  const h = hostOf(host);
  const out: string[] = [];
  for (const it of items) {
    if (it.status !== "pending" && it.status !== "running") continue;
    if (hostOf(it.addr) !== h) continue;
    const r = it.install;
    if (r && (r.via === "console-path" || r.via === "library")) out.push(r.path);
  }
  return out;
}

/** True when `path` is the folder of a run going on now, or holds a file a queued or
 *  running install still reads (`queuedPaths`). */
export function leftoverInUse(
  path: string,
  host: string,
  queuedPaths: readonly string[],
): boolean {
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (cur?.busy && (cur.target?.dest === path || cur.result?.dest === path))
    return true;
  // A run that is going and has not worked out its folder yet: hold every folder.
  if (cur?.busy && !cur.target) return true;
  if (cur?.lostUnpackJob?.dest === path) return true;
  return queuedPaths.some((p) => p === path || p.startsWith(`${path}/`));
}

/** Looks for unpacked folders earlier runs left on this console. `queuedPaths` gives the
 *  files queued installs read, asked again for each folder. */
export async function scanArchiveLeftovers(
  host: string,
  queuedPaths: () => readonly string[],
): Promise<void> {
  if (archiveLeftoversFor(useArchiveInstallStore.getState(), host)?.scanning) return;
  putLeftovers(host, { scanning: true });
  try {
    const items = await findArchiveLeftovers(host, (p) =>
      leftoverInUse(p, host, queuedPaths()),
    );
    putLeftovers(host, { items, scanning: false });
  } catch {
    putLeftovers(host, { items: [], scanning: false });
  }
}

/** Deletes the leftover folders found by the last scan (those still not in use, checked again
 *  before each try: `queuedPaths` is read each time). */
export async function removeArchiveLeftovers(
  host: string,
  queuedPaths: () => readonly string[],
): Promise<void> {
  const cur = archiveLeftoversFor(useArchiveInstallStore.getState(), host);
  if (!cur || cur.removing || cur.items.length === 0) return;
  putLeftovers(host, { removing: true, error: null });
  const kept: ArchiveLeftover[] = [];
  let error: string | null = null;
  for (const it of cur.items) {
    const inUse = () => leftoverInUse(it.path, host, queuedPaths());
    if (inUse()) {
      kept.push(it);
      continue;
    }
    try {
      if (!(await removeConsoleFolder(host, it.path, undefined, () => !inUse())))
        kept.push(it);
    } catch (e) {
      kept.push(it);
      error = `${it.path}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  putLeftovers(host, { items: kept, removing: false, error });
  // The chosen archive's folder may have been one of them: what is already there changed.
  await planTarget(host);
}

/** Forgets this console's archive (the user is done with it). A running one stays. */
export function clearArchiveInstall(host: string): void {
  const key = hostOf(host);
  useArchiveInstallStore.setState((s) => {
    if (!s.byHost[key] || s.byHost[key].busy) return s;
    const rest = { ...s.byHost };
    delete rest[key];
    return { byHost: rest };
  });
}

// ── An archive whose parts are behind download links ─────────────────────────────────────

/** The links in a pasted block: one per line (or separated by spaces), http(s) only, each
 *  once, in the order given. */
export function parseArchiveLinks(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\s+/)) {
    const link = raw.trim();
    if (!/^https?:\/\/\S+$/i.test(link) || out.includes(link)) continue;
    out.push(link);
  }
  return out;
}

interface LinkStatus {
  written?: number;
  total?: number;
  done?: boolean;
  cancelled?: boolean;
  error?: string | null;
}

/** The Tasks entry of a download of parts; its row opens the screen with the archive card. */
const ARCHIVE_LINKS_ORIGIN = "pkg.archive-links";

/** What downloading the parts needs from the app. Injected so it is testable. */
export interface ArchiveLinkDeps {
  /** Starts one link downloading to this computer, keeping the file's own name. */
  start: (
    url: string,
    insecureTls: boolean,
  ) => Promise<{ download_id?: string; path?: string; total?: number }>;
  status: (id: string) => Promise<LinkStatus>;
  cancel: (id: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Downloads an archive's parts from `links` to this computer, one after another, then opens
 * the first part as this console's archive (which lists its packages, ready to install).
 *
 * A multi-part RAR is one archive in several files; each link is one file. They are saved
 * side by side under their own names, which is how the parts find each other.
 */
export async function downloadArchiveParts(
  host: string,
  links: string[],
  insecureTls: boolean,
  deps: ArchiveLinkDeps,
): Promise<void> {
  const key = hostOf(host);
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (cur?.busy || cur?.downloading || links.length === 0) return;
  useArchiveInstallStore.setState((st) => ({
    byHost: {
      ...st.byHost,
      [key]: {
        ...fresh(""),
        downloading: {
          index: 1,
          count: links.length,
          written: 0,
          total: 0,
          stopRequested: false,
        },
      },
    },
  }));
  const paths: string[] = [];
  // In Tasks as well, so it is seen and can be stopped from any screen, and the app is not
  // closed under it (#1430). Named after the file, never the link: a link can carry a token.
  let taskId: string | null = null;
  const endTask = (status: "done" | "failed" | "cancelled", detail?: string) => {
    if (taskId) useTaskStore.getState().finishTask(taskId, status, detail ? { detail } : {});
    taskId = null;
  };
  const fail = (error: string) => {
    endTask(
      "failed",
      error === "no_first_part"
        ? trStatic(
            "arcpkg.noFirstPart",
            "The files were downloaded, but none of them is the first part of an archive (.zip, .7z, .rar or .part1.rar). Check the links.",
          )
        : error,
    );
    put(host, { downloading: null, downloaded: paths, error });
  };
  const cancelled = () => {
    endTask("cancelled");
    put(host, { downloading: null, downloaded: paths });
  };
  const stopped = () =>
    archiveInstallFor(useArchiveInstallStore.getState(), host)?.downloading
      ?.stopRequested ?? true;
  // A Stop pressed while a request was out (starting a part, reading its status) must survive
  // the progress write that follows it: writing `false` there lost the Stop.
  const stopAsked = () =>
    archiveInstallFor(useArchiveInstallStore.getState(), host)?.downloading
      ?.stopRequested ?? false;

  for (const [i, url] of links.entries()) {
    const which = `part ${i + 1} of ${links.length}`;
    put(host, {
      downloading: {
        index: i + 1,
        count: links.length,
        written: 0,
        total: 0,
        stopRequested: stopAsked(),
      },
    });
    let started: { download_id?: string; path?: string; total?: number };
    try {
      started = await deps.start(url, insecureTls);
    } catch (e) {
      return fail(
        tx(
          "arcpkg.dl_start_failed",
          { which, error: e instanceof Error ? e.message : String(e) },
          "Could not start downloading {which}: {error}",
        ),
      );
    }
    const id = started.download_id;
    if (!id || !started.path)
      return fail(tx("arcpkg.dl_not_started", { which }, "The engine did not start downloading {which}."));
    const detail = tx(
      "arcpkg.links.progress",
      { n: i + 1, count: links.length },
      "Downloading file {n} of {count} to this computer…",
    );
    if (!taskId) {
      const name = started.path.replace(/\\/g, "/").split("/").pop() ?? "";
      taskId = useTaskStore.getState().registerTask({
        kind: "download",
        origin: ARCHIVE_LINKS_ORIGIN,
        label: tx("arcpkg.task", { name }, "Packages from {name}"),
        detail,
        consoleId: host,
        status: "running",
        control: { owner: "archive-download", host },
      });
    }
    for (;;) {
      let st: LinkStatus;
      try {
        st = await deps.status(id);
      } catch (e) {
        return fail(
          tx(
            "arcpkg.dl_lost",
            { which, error: e instanceof Error ? e.message : String(e) },
            "Lost track of {which}: {error}",
          ),
        );
      }
      if (st.error) return fail(tx("arcpkg.dl_failed", { which, error: st.error }, "Downloading {which} failed: {error}"));
      if (st.cancelled) return cancelled();
      if (st.done) break;
      put(host, {
        downloading: {
          index: i + 1,
          count: links.length,
          written: st.written ?? 0,
          total: st.total ?? started.total ?? 0,
          stopRequested: stopAsked(),
        },
      });
      const total = st.total ?? started.total ?? 0;
      useTaskStore.getState().updateTask(taskId, {
        detail,
        progress:
          total > 0
            ? { current: st.written ?? 0, total, unit: "bytes" as const }
            : undefined,
      });
      await deps.sleep(1000);
      if (stopped()) {
        await deps.cancel(id).catch(() => {});
        return cancelled();
      }
    }
    paths.push(started.path);
  }

  const first = paths.find((p) => isArchiveFirstVolume(p));
  if (!first) return fail("no_first_part");
  endTask("done");
  // Open it exactly as if the user had chosen that file, keeping the list of what was fetched.
  await chooseArchive(host, first);
  put(host, { downloaded: paths });
}

/** Asks a running download of parts to stop after cancelling the part in flight. */
export function stopArchiveDownload(host: string): void {
  const cur = archiveInstallFor(useArchiveInstallStore.getState(), host);
  if (cur?.downloading)
    put(host, { downloading: { ...cur.downloading, stopRequested: true } });
}
