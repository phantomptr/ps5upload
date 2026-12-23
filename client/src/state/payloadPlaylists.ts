import { create } from "zustand";
import { withLocalCopy } from "../lib/materialize";

import { hostOf } from "../lib/addr";
import { isTauriEnv } from "../lib/tauriEnv";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { randomHexId } from "../lib/randomId";
import {
  payloadPlaylistsLoad,
  payloadPlaylistsSave,
  payloadsLocalInventory,
  sendConsolePayload,
  sendPayloadChecked,
} from "../api/ps5";
import {
  autoStepDecision,
  kernelPatcherOf,
  loadKernelSends,
  rememberKernelSend,
  type AutoRunContext,
} from "../lib/autoLoaderGuard";
import { consoleStayedSince } from "../lib/loaderSettle";
import { parseRemotePath } from "../lib/remotePath";
import { useConnectionsStore } from "./connections";
import { payloadSendRefusalText } from "../lib/payloadSendRefusal";
import { log } from "./logs";
import { trStatic } from "../lib/trStatic";
import { importedPlaylists, withOwnTargetsOnly, type PlaylistExport } from "../lib/playlistShare";
import {
  appendStep,
  consolePathOf,
  DEFAULT_AUTO_LOADER,
  isRepoStep,
  movePlaylistDown,
  movePlaylistUp,
  moveStepDown,
  moveStepUp,
  patchPlaylist,
  removePlaylist,
  removeStep,
  RepoStepNotSaved,
  resolveRepoStepPath,
  type AutoLoaderConfig,
  type Playlist,
  type PlaylistRunStatus,
  type PlaylistStep,
} from "../lib/playlistOps";

/** The payload library for `resolveRepoStepPath`. Only saved copies: a step never downloads
 *  a payload itself (Payloads › Library does). */
const REPO_RESOLVE_DEPS = {
  localInventory: () => payloadsLocalInventory(),
};

/**
 * Persisted payload-playlist store.
 *
 * A playlist is a named ordered list of (payload_path, sleep_after_ms)
 * steps the user can replay against any reachable PS5. Useful for
 * scripted boot sequences — e.g. send a loader, sleep 5s for it to
 * settle, send a debug payload, sleep 2s, send the launcher.
 *
 * Whole-document persistence: the entire playlist set is saved to
 * `payload_playlists.json` after every mutation (debounced 300 ms).
 * A single-document store keeps editing snappy and import/export a
 * one-file affair; per-playlist sharding would only matter if users
 * accumulated thousands of playlists, which they won't.
 *
 * The runner uses generation-counted cancellation (same pattern as
 * uploadQueue): every `start()` bumps `runId`; every await re-checks
 * before mutating state. `stop()` just bumps the counter.
 *
 * PER-HOST (multi-console). A run is owned by the console it was launched
 * against (`runStatusByHost`, keyed by the playlist-wide host passed to
 * `run()`), with its OWN generation counter and sleep-abort controller. Two
 * consoles can each run a playlist at the same time without one's Stop or
 * completion clobbering the other's banner. The playlist *documents* stay
 * global (they're reusable scripts); only the live run state is per-console.
 */

export interface PlaylistDocument {
  playlists: Playlist[];
  /** Persisted alongside the playlists in the same JSON file — it's a
   *  property OF the playlist set (which one auto-runs), so co-locating it
   *  keeps import/export a single document and avoids a second store. */
  autoLoader?: AutoLoaderConfig;
}

interface PlaylistState {
  playlists: Playlist[];
  loaded: boolean;
  /** The one playlist that auto-runs when a console's helper becomes
   *  ready. See AutoLoaderConfig. Drives the Auto-loader card in the
   *  Playlists panel and the trigger in AppShell's status poller. */
  autoLoader: AutoLoaderConfig;
  /** Live status of each console's running playlist, keyed by bare host
   *  (port-stripped). The SendPayload screen renders a banner from the
   *  active console's slot so the user always knows whether that console's
   *  runner is mid-step, sleeping, or settled. Reads go through
   *  `runStatusForHost(s, host)`. */
  runStatusByHost: Record<string, PlaylistRunStatus>;

  hydrate: () => Promise<void>;

  // CRUD on playlists
  createPlaylist: (name: string) => string;
  renamePlaylist: (id: string, name: string) => void;
  deletePlaylist: (id: string) => void;
  setContinueOnFailure: (id: string, b: boolean) => void;
  movePlaylistUp: (id: string) => void;
  movePlaylistDown: (id: string) => void;

  // CRUD on steps within a playlist
  addStep: (id: string, step: PlaylistStep) => void;
  removeStep: (id: string, index: number) => void;
  moveStepUp: (id: string, index: number) => void;
  moveStepDown: (id: string, index: number) => void;
  updateStep: (id: string, index: number, patch: Partial<PlaylistStep>) => void;

  // Run control
  /** `opts.auto`: an automatic run (the auto-loader, an unattended bring-up). Each step is
   *  checked against what the console runs first (lib/autoLoaderGuard autoStepDecision); a
   *  person's Run sends every step. */
  run: (id: string, host: string, port: number, opts?: { auto?: AutoRunContext }) => Promise<void>;
  /** Stop the run owned by `host` (the console the run was launched against).
   *  Other consoles' runs are untouched. */
  stop: (host: string) => void;

  /** Patch the auto-loader config (enable/disable, choose playlist). */
  setAutoLoader: (patch: Partial<AutoLoaderConfig>) => void;
  /** Add an exported set's playlists beside these (new ids, names kept apart). Its auto-loader
   *  choice is taken only when none is set here. Returns how many playlists were added. */
  /** Adds the file's playlists. `ownHosts` are this user's consoles: a step address that is not
   *  one of them is left out, and the file never turns the auto-loader on. Answers how many
   *  playlists came in and how many steps lost an address. */
  importPlaylists: (doc: PlaylistExport, ownHosts: readonly string[]) => { added: number; dropped: number };
}

const SAVE_DEBOUNCE_MS = 300;

/** Stable idle status returned by `runStatusForHost` for a console with no
 *  run. MUST be a singleton so Zustand selectors comparing by `Object.is`
 *  stay stable (a fresh `{ kind: "idle" }` per render would thrash). */
const IDLE_RUN_STATUS: PlaylistRunStatus = { kind: "idle" };

const keyOf = (host: string | null | undefined): string =>
  host?.trim() ? hostOf(host) : "";

/** Read one console's playlist run status from a store snapshot. */
export function runStatusForHost(
  s: { runStatusByHost: Record<string, PlaylistRunStatus> },
  host: string | null | undefined,
): PlaylistRunStatus {
  return s.runStatusByHost[keyOf(host)] ?? IDLE_RUN_STATUS;
}

function newId(): string {
  return randomHexId();
}

/** The saved document being read (see `hydrate`). */
let hydrating: Promise<void> | null = null;

/** Where the web UI keeps its playlists and auto-run choice: this browser's storage, not shared
 *  with other browsers, so the auto-run playlist runs only from a browser it was turned on in. */
export const BROWSER_PLAYLISTS_KEY = "ps5upload.payload_playlists.v1";

/** The saved document, or an empty one for nothing saved or something unreadable. */
export function browserPlaylistDocument(raw: string | null): Partial<PlaylistDocument> {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object") return {};
    const doc = v as Partial<PlaylistDocument>;
    return {
      playlists: Array.isArray(doc.playlists) ? doc.playlists : undefined,
      autoLoader: doc.autoLoader && typeof doc.autoLoader === "object" ? doc.autoLoader : undefined,
    };
  } catch {
    return {};
  }
}

export const usePayloadPlaylistsStore = create<PlaylistState>((set, get) => {
  // Per-console generation counters (shared lib/runGen). Lazily created per
  // host key the first time a console runs, so each console's run() and
  // stop() only affect that console's runner.
  const gens = new Map<string, ReturnType<typeof createRunGen>>();
  const genFor = (key: string) => {
    let g = gens.get(key);
    if (!g) {
      g = createRunGen();
      gens.set(key, g);
    }
    return g;
  };
  // Per-console abort controllers for the runner's sleep step. Set on every
  // `run()` so a stale stop() can't cancel a fresh run; cleared when the
  // runner exits the sleep cleanly. `stop(host)` aborts that console's so
  // `cancellableSleep` resolves immediately and the runner notices the
  // runId change at its next isLive() check.
  const aborts = new Map<string, AbortController>();
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  /** Write one console's run status (merges into the byHost map). */
  const setRunStatus = (key: string, status: PlaylistRunStatus) =>
    set((s) => ({
      runStatusByHost: { ...s.runStatusByHost, [key]: status },
    }));

  const scheduleSave = () => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const { playlists, autoLoader } = get();
      const doc: PlaylistDocument = { playlists, autoLoader };
      // The file is the desktop app's; the web UI keeps the same document in this browser.
      if (!isTauriEnv()) {
        safeSetItem(BROWSER_PLAYLISTS_KEY, JSON.stringify(doc));
        return;
      }
      void payloadPlaylistsSave(doc).catch((e) => {
        // Same rationale as upload-queue: log so it lands in the
        // dev console + Windows engine.log; a UI toast is future
        // work but would need throttling.
        log.error("playlist", `save failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }, SAVE_DEBOUNCE_MS);
  };

  return {
    playlists: [],
    loaded: false,
    runStatusByHost: {},
    autoLoader: DEFAULT_AUTO_LOADER,

    async hydrate() {
      // Browser-only contexts: Tauri invoke unavailable. Same rationale
      // as uploadQueue.hydrate — silently no-op so the user-visible Logs
      // tab doesn't fill with "invoke undefined" errors during dev/test.
      const w = window as unknown as { isTauri?: boolean; __TAURI_INTERNALS__?: unknown };
      if (!w.isTauri && !w.__TAURI_INTERNALS__) {
        // The web UI: the playlists this browser saved (see scheduleSave). Read once, like the
        // file: a later read would put back what an edit since then changed.
        if (get().loaded) return;
        const doc = browserPlaylistDocument(safeGetItem(BROWSER_PLAYLISTS_KEY));
        set({
          playlists: doc.playlists ?? [],
          autoLoader: { ...DEFAULT_AUTO_LOADER, ...(doc.autoLoader ?? {}) },
          loaded: true,
        });
        return;
      }
      // Once: the app loads it at startup and Payloads › Send asks again when it opens, and a
      // second read finishing later would put the file back over a change made in between.
      if (get().loaded) return;
      hydrating ??= (async () => {
        try {
          const doc = await payloadPlaylistsLoad<Partial<PlaylistDocument>>();
          set({
            playlists: doc.playlists ?? [],
            autoLoader: { ...DEFAULT_AUTO_LOADER, ...(doc.autoLoader ?? {}) },
            loaded: true,
          });
        } catch (e) {
          // load_json_or_default returns {} for missing file, so a
          // throw here means real corruption. Log + fall through to
          // empty state so the user can rebuild — the alternative
          // (blocking the screen with an error) hides every other
          // payload feature behind a recoverable issue.
          log.error("playlist", `hydrate failed: ${e instanceof Error ? e.message : String(e)}`);
          set({ loaded: true });
        } finally {
          hydrating = null;
        }
      })();
      await hydrating;
    },

    createPlaylist(name) {
      const id = newId();
      const now = Date.now();
      const playlist: Playlist = {
        id,
        name: name || "Untitled playlist",
        steps: [],
        continueOnFailure: false,
        createdAt: now,
        updatedAt: now,
      };
      set((s) => ({ playlists: s.playlists.concat(playlist) }));
      scheduleSave();
      return id;
    },

    renamePlaylist(id, name) {
      set((s) => ({
        playlists: patchPlaylist(s.playlists, id, {
          name: name || "Untitled playlist",
        }),
      }));
      scheduleSave();
    },

    deletePlaylist(id) {
      set((s) => ({ playlists: removePlaylist(s.playlists, id) }));
      scheduleSave();
    },

    setContinueOnFailure(id, b) {
      set((s) => ({
        playlists: patchPlaylist(s.playlists, id, { continueOnFailure: b }),
      }));
      scheduleSave();
    },

    movePlaylistUp(id) {
      set((s) => ({ playlists: movePlaylistUp(s.playlists, id) }));
      scheduleSave();
    },

    movePlaylistDown(id) {
      set((s) => ({ playlists: movePlaylistDown(s.playlists, id) }));
      scheduleSave();
    },

    addStep(id, step) {
      set((s) => ({ playlists: appendStep(s.playlists, id, step) }));
      scheduleSave();
    },

    removeStep(id, index) {
      set((s) => ({ playlists: removeStep(s.playlists, id, index) }));
      scheduleSave();
    },

    moveStepUp(id, index) {
      set((s) => ({ playlists: moveStepUp(s.playlists, id, index) }));
      scheduleSave();
    },

    moveStepDown(id, index) {
      set((s) => ({ playlists: moveStepDown(s.playlists, id, index) }));
      scheduleSave();
    },

    updateStep(id, index, patch) {
      const list = get().playlists;
      const pl = list.find((p) => p.id === id);
      if (!pl || index < 0 || index >= pl.steps.length) return;
      const steps = pl.steps.slice();
      steps[index] = { ...steps[index], ...patch };
      set({ playlists: patchPlaylist(list, id, { steps }) });
      scheduleSave();
    },

    async run(id, host, port, opts) {
      const playlist = get().playlists.find((p) => p.id === id);
      if (!playlist) return;
      // A run is owned by the console it's launched against. Only block if
      // THIS console is already mid-run; another console running its own
      // playlist is fine.
      const key = keyOf(host);
      const cur = get().runStatusByHost[key]?.kind;
      if (cur === "running" || cur === "sleeping") {
        return;
      }
      // Stamp "recently run" (on start, so a run that fails mid-way still
      // counts as recently used). Direct map rather than patchPlaylist so
      // updatedAt isn't bumped — running isn't a content edit. Persisted
      // so the Recently-run strip survives an app restart.
      set((s) => ({
        playlists: s.playlists.map((p) =>
          p.id === id ? { ...p, lastRunAt: Date.now() } : p,
        ),
      }));
      scheduleSave();
      const g = genFor(key);
      const myRun = g.next();
      // Fresh abort signal for this run. stop(host) will fire it; the
      // sleep races against it so a Stop click during a long sleep
      // doesn't wait out the timer.
      const myAbortCtl = new AbortController();
      aborts.set(key, myAbortCtl);
      const myAbort = myAbortCtl.signal;
      const isLive = () => g.isLive(myRun);

      let successCount = 0;
      let failureCount = 0;
      const failures: { stepIndex: number; error: string }[] = [];

      for (let i = 0; i < playlist.steps.length; i++) {
        if (!isLive()) return;
        const step = playlist.steps[i];
        // Per-step overrides take precedence over the playlist-wide
        // host/port supplied to run(). Empty string / 0 / undefined
        // all fall back to the playlist defaults.
        const stepHost = step.ip && step.ip.trim() ? step.ip.trim() : host;
        const stepPort =
          typeof step.port === "number" && step.port > 0 ? step.port : port;
        setRunStatus(key, {
          kind: "running",
          playlistId: id,
          stepIndex: i,
          host,
        });

        // An automatic run never sends what already runs there, nor a kernel patcher (kstuff)
        // a second time in one console boot: loading one twice can panic the console.
        if (opts?.auto) {
          // The run's reading (process list, uptime) is of `host`: a step sent to another console
          // (its own IP) is judged only by what is known of that one.
          const ctx: AutoRunContext =
            keyOf(stepHost) === key
              ? opts.auto
              : { running: null, bootMs: null, stayedSince: (t) => consoleStayedSince(stepHost, t) };
          const decision = autoStepDecision(step, ctx, loadKernelSends(keyOf(stepHost)));
          if (!decision.send) {
            const stepName =
              step.payloadLabel || (step.path.split(/[\\/]/).pop() ?? step.payloadId ?? step.path);
            log.info(
              "playlist",
              decision.why === "running"
                ? `step ${i + 1} (${stepName}) not sent to ${stepHost}: it is already running`
                : `step ${i + 1} (${stepName}) not sent to ${stepHost}: a kernel patcher sent since this console started is never sent again automatically (Run sends it)`,
            );
            successCount++;
            continue;
          }
        }

        try {
          // Repo-sourced step (#129): the copy saved in the app's library. The app doesn't
          // download payloads, so with none the step fails and says to pick the file (the
          // Playlists tab offers to turn it into a file step). A resolved path is kept on the
          // step.
          let sendPath = step.path;
          if (isRepoStep(step)) {
            const label = step.payloadLabel || (step.payloadId as string);
            try {
              sendPath = await resolveRepoStepPath(step.payloadId as string, REPO_RESOLVE_DEPS, label);
            } catch (e) {
              if (!(e instanceof RepoStepNotSaved)) throw e;
              throw new RepoStepNotSaved(
                e.payloadId,
                label,
                trStatic("playlist_step_not_saved", "{name} isn't on this computer: pick the file", {
                  name: label,
                }),
              );
            }
            if (isLive() && sendPath && sendPath !== step.path) {
              set((s) => ({
                playlists: s.playlists.map((p) =>
                  p.id === id
                    ? {
                        ...p,
                        // Only the step this was resolved for: steps removed or moved while the
                        // run was going (it may run on another console than the one on screen)
                        // would put this file on a different step, for good.
                        steps: p.steps.map((st, idx) =>
                          idx === i && st.payloadId === step.payloadId && st.path === step.path
                            ? { ...st, path: sendPath }
                            : st,
                        ),
                      }
                    : p,
                ),
              }));
              scheduleSave();
            }
          }
          if (!isLive()) return;
          const onConsole = consolePathOf(sendPath);
          if (onConsole) {
            // A payload stored on the PS5 (#900): the engine reads it there and sends it.
            await sendConsolePayload(stepHost, onConsole, stepPort, !!opts?.auto);
          } else {
            await ensureShareSaved(sendPath);
            // A step on a saved server is copied here first (the loader sends local bytes), and
            // the copy goes once it is sent.
            await withLocalCopy(sendPath, (local) => sendPayloadChecked(stepHost, local, stepPort, !!opts?.auto));
          }
          const patcher = kernelPatcherOf(step);
          if (patcher) rememberKernelSend(keyOf(stepHost), patcher, Date.now());
          successCount++;
        } catch (e) {
          const errMsg = payloadSendRefusalText(e);
          failureCount++;
          failures.push({ stepIndex: i, error: errMsg });
          // Log every step failure: the run-status banner is transient (gone by
          // the time a user files a bug report), so this is the only durable
          // trace of "my playlist / auto-loader didn't run". Includes the step
          // file + target so a maintainer can see exactly what failed where.
          const stepName =
            step.payloadLabel ||
            (step.path.split(/[\\/]/).pop() ?? step.payloadId ?? step.path);
          log.warn(
            "playlist",
            `step ${i + 1} (${stepName}) failed on ${stepHost}:${stepPort} — ${errMsg}`,
          );
          if (!playlist.continueOnFailure) {
            if (isLive()) {
              setRunStatus(key, {
                kind: "failed",
                playlistId: id,
                host,
                stepIndex: i,
                error: errMsg,
              });
            }
            return;
          }
        }

        if (!isLive()) return;
        if (step.sleepMs > 0 && i < playlist.steps.length - 1) {
          setRunStatus(key, {
            kind: "sleeping",
            playlistId: id,
            host,
            stepIndex: i,
            sleepStartedAtMs: Date.now(),
            sleepDurationMs: step.sleepMs,
          });
          await cancellableSleep(step.sleepMs, myAbort);
          // After the sleep returns (whether timed out or cancelled),
          // re-check liveness so a Stop during sleep doesn't push
          // through to "running" on the next step.
          if (!isLive()) return;
        }
      }

      if (isLive()) {
        setRunStatus(key, {
          kind: "done",
          playlistId: id,
          host,
          successCount,
          failureCount,
          failures,
        });
      }
      // Clean up this run's abort controller if it's still the active one
      // (a later run() on the same host would have replaced it).
      if (aborts.get(key) === myAbortCtl) aborts.delete(key);
    },

    stop(host) {
      const key = keyOf(host);
      genFor(key).next();
      // Abort any in-flight sleep on this console so the runner's await
      // resolves now instead of when the timer would have fired.
      aborts.get(key)?.abort();
      aborts.delete(key);
      setRunStatus(key, { kind: "idle" });
    },

    setAutoLoader(patch) {
      set((s) => ({ autoLoader: { ...s.autoLoader, ...patch } }));
      scheduleSave();
    },

    importPlaylists(doc, ownHosts) {
      const s = get();
      const mine = withOwnTargetsOnly(doc.playlists, ownHosts);
      const { playlists, idMap } = importedPlaylists(s.playlists, mine.playlists, newId, Date.now());
      const here = s.autoLoader;
      const there = doc.autoLoader;
      const adopt = !!there && here.playlistId === null && here.bringUpPlaylistId === null;
      set({
        playlists: s.playlists.concat(playlists),
        autoLoader: adopt
          ? {
              // Never on because a file said so (and not left on to run the file's playlist
              // unattended): the user turns it on after looking at what came in.
              enabled: false,
              playlistId: there.playlistId ? (idMap.get(there.playlistId) ?? null) : null,
              bringUpPlaylistId: there.bringUpPlaylistId ? (idMap.get(there.bringUpPlaylistId) ?? null) : null,
              // Each console's choice is this device's (its consoles, its playlist ids).
              ...(here.bringUpByConsole ? { bringUpByConsole: here.bringUpByConsole } : {}),
            }
          : here,
      });
      scheduleSave();
      return { added: playlists.length, dropped: mine.dropped };
    },
  };
});

/** A step on a network share names the share by this device's id for it: one saved on another
 *  device (an imported playlist) or removed since is not here, and the step says so. */
async function ensureShareSaved(path: string): Promise<void> {
  const remote = parseRemotePath(path);
  if (!remote) return;
  const store = useConnectionsStore.getState();
  if (!store.loaded) await store.load().catch(() => {});
  const now = useConnectionsStore.getState();
  // Not known (the engine did not answer): the copy below says what went wrong.
  if (!now.loaded || now.connections.some((c) => c.id === remote.connectionId)) return;
  const name = remote.path.split("/").filter(Boolean).pop() ?? path;
  throw new Error(
    trStatic(
      "playlist_step_share_missing",
      "The network share for {name} isn't saved on this device. Add it in Shared Folders, or choose the file again.",
      { name },
    ),
  );
}

/** Sleep that resolves early if `signal` aborts. AbortError is
 *  swallowed — caller treats both timer-fire and abort the same way
 *  (it re-checks isLive() after this returns).
 *
 *  2.12.0: the underlying timer/listener dance is now in
 *  lib/cancellableSleep; we wrap to preserve the resolve-on-abort
 *  semantics this caller relies on. */
import {
  cancellableSleep as canonicalCancellableSleep,
  isAbortError,
} from "../lib/cancellableSleep";
import { createRunGen } from "../lib/runGen";

async function cancellableSleep(
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  try {
    await canonicalCancellableSleep(ms, signal);
  } catch (e) {
    if (!isAbortError(e)) throw e;
    // Swallow AbortError — caller re-checks isLive() to decide.
  }
}
