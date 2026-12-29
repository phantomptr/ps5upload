import { useCallback, useEffect, useRef, useState } from "react";
import { pickPaths } from "../../lib/pickPath";
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  CircleDashed,
  Clock,
  Download,
  FilePlus,
  FolderOpen,
  HardDrive,
  ListPlus,
  Pencil,
  Play,
  Plus,
  Server,
  Square,
  Trash2,
  Upload,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import { Button, ErrorCard, Modal, Spinner, Badge, Select, Toggle } from "../../components";
import { ConsoleChip } from "../../components/ConsoleChip";
import { useTr } from "../../state/lang";
import { BrowseButton, BrowseMenu, PathLabel } from "../../components/BrowseButton";
import { useNavigate } from "react-router";
import { engineCaps } from "../../api/engine";
import { useConnectionsStore } from "../../state/connections";
import { isRemotePath } from "../../lib/remotePath";
import { ConsolePayloadPicker } from "./ConsolePayloadPicker";
import {
  runStatusForHost,
  usePayloadPlaylistsStore,
} from "../../state/payloadPlaylists";
import {
  consolePathOf,
  consoleStepPath,
  isPayloadPath,
  sanitiseSleepMs,
  type Playlist,
} from "../../lib/playlistOps";
import { payloadsCatalog } from "../../api/ps5";
import { buildPlaylistExport, parsePlaylistExport } from "../../lib/playlistShare";
import { isAndroid, isMobile } from "../../lib/platform";
import { isTauriEnv, safeUnlisten } from "../../lib/tauriEnv";
import { log } from "../../state/logs";
import { physicalPointInRect } from "./dropZone";
import { formatAgo } from "../../lib/formatDate";
import { useRosterStore } from "../../state/roster";
import { useConnectionStore } from "../../state/connection";
import { BringUpPlaylistSelect } from "../Settings/ConsoleBringUp";

/**
 * Playlist editor + runner panel for the SendPayload screen.
 *
 * Each playlist is an ordered list of (payload_path, sleep_ms_after)
 * steps. Users create playlists, add steps via the same file picker
 * the main form uses, and click Run to send each payload in sequence
 * with the configured sleep between steps. The store handles
 * persistence + cancellation; this component is purely the UI.
 */
export function PlaylistsPanel({ host, port }: { host: string; port: number }) {
  const tr = useTr();
  const playlists = usePayloadPlaylistsStore((s) => s.playlists);
  const loaded = usePayloadPlaylistsStore((s) => s.loaded);
  const runStatus = usePayloadPlaylistsStore((s) => runStatusForHost(s, host));
  const hydrate = usePayloadPlaylistsStore((s) => s.hydrate);
  const createPlaylist = usePayloadPlaylistsStore((s) => s.createPlaylist);
  const stop = usePayloadPlaylistsStore((s) => s.stop);
  const run = usePayloadPlaylistsStore((s) => s.run);

  // Export and import (playlists, the auto-loader choice, custom repos) as one JSON file.
  const [shareMsg, setShareMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const exportPlaylists = async () => {
    setShareMsg(null);
    try {
      const st = usePayloadPlaylistsStore.getState();
      const doc = buildPlaylistExport(st.playlists, st.autoLoader, await payloadsCatalog().catch(() => []), Date.now());
      const fileName = `ps5upload-playlists-${new Date().toISOString().slice(0, 10)}.json`;
      const json = JSON.stringify(doc, null, 2);
      if (!isTauriEnv()) {
        const { browserDownloadText } = await import("../../lib/browserDownload");
        browserDownloadText(fileName, json, "application/json");
        setShareMsg({ ok: true, text: tr("playlists_exported", { name: fileName }, `Saved ${fileName}`) });
        return;
      }
      const { pickSaveDest } = await import("../../lib/pickSaveDest");
      const { writeTextFileToPath } = await import("../../lib/saveTextFile");
      const dest = isAndroid()
        ? ""
        : await pickSaveDest({ defaultPath: fileName, filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!isAndroid() && (!dest || typeof dest !== "string")) return;
      await writeTextFileToPath(dest ?? "", json, fileName);
      setShareMsg({ ok: true, text: tr("playlists_exported", { name: dest || fileName }, `Saved ${dest || fileName}`) });
    } catch (e) {
      setShareMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  };
  const applyImport = async (text: string) => {
    const doc = parsePlaylistExport(text);
    // The file's custom repos are not added: a repo step runs from a copy saved here
    // (Payloads › Library downloads them), or asks for the file.
    // A step's own address is kept only when it is one of this user's consoles.
    const ownHosts = [
      useConnectionStore.getState().host,
      ...useRosterStore.getState().profiles.map((p) => p.host),
    ];
    const { added, dropped } = usePayloadPlaylistsStore.getState().importPlaylists(doc, ownHosts);
    const imported = tr("playlists_imported_only", { count: added }, `Imported ${added} playlist(s)`);
    setShareMsg({
      ok: true,
      text: dropped
        ? `${imported} ${tr(
            "playlists_imported_addresses_dropped",
            { count: dropped },
            `${dropped} step(s) named an address that is not one of your consoles. Those addresses were left out: the steps go to the console you run the playlist on.`,
          )}`
        : imported,
    });
  };
  const importPlaylists = async () => {
    setShareMsg(null);
    if (!isTauriEnv()) {
      importInputRef.current?.click();
      return;
    }
    try {
      const { readTextFileFromPath } = await import("../../lib/saveTextFile");
      const { pickPath } = await import("../../lib/pickPath");
      // Not the system dialog directly: on Android it answers with a content:// URI.
      const src = await pickPath({ purpose: "playlists", mode: "file", thisDevice: true, filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!src) return;
      await applyImport(await readTextFileFromPath(src));
    } catch (e) {
      setShareMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  };

  useEffect(() => {
    if (!loaded) void hydrate();
  }, [loaded, hydrate]);

  // Create a playlist from a set of paths (dropped or multi-selected),
  // keeping only real payload files. Reads the store via getState() rather
  // than closing over the reactive `playlists` value, so the drag-drop
  // effect below can depend on a STABLE callback (no re-subscribe churn).
  // Returns the number of steps added (0 = nothing usable was supplied).
  const createFromPaths = useCallback((paths: string[]): number => {
    const payloads = paths.filter(isPayloadPath);
    if (payloads.length === 0) {
      // Leave a trace when a drop/pick produced nothing usable, so a user who
      // dropped (say) a .pkg and saw "nothing happen" shows up in a bug report.
      if (paths.length > 0) {
        log.warn(
          "playlist",
          `drop/pick ignored — no payload files among ${paths.length} path(s)`,
        );
      }
      return 0;
    }
    const st = usePayloadPlaylistsStore.getState();
    const base =
      basename(payloads[0]).replace(/\.[^.]+$/, "") || "New playlist";
    const existing = new Set(st.playlists.map((p) => p.name));
    let name = base;
    let n = 2;
    while (existing.has(name)) name = `${base} ${n++}`;
    const id = st.createPlaylist(name);
    for (const p of payloads) st.addStep(id, { path: p, sleepMs: 0 });
    log.info(
      "playlist",
      `created "${name}" with ${payloads.length} step(s) from drop/pick`,
    );
    return payloads.length;
  }, []);

  // Drag one or more payload files onto the DROPZONE to spin up a playlist in
  // one gesture. Desktop only — Android has no webview drag-drop, so the
  // "From files…" multi-picker below covers it there.
  const [dropActive, setDropActive] = useState(false);
  // Tauri's drag-drop is a single window-global event with no element
  // targeting, so we hit-test the drop position against the dropzone's rect.
  // Without this, dropping a payload file ANYWHERE on the Payloads screen
  // (sidebar, a card, the send form) would silently fabricate a playlist.
  const dropZoneRef = useRef<HTMLDivElement | null>(null);
  const dragHasPayloadRef = useRef(false);
  useEffect(() => {
    if (!isTauriEnv() || isMobile()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    // Tauri reports drop position in PHYSICAL pixels; getBoundingClientRect is
    // CSS pixels — divide by devicePixelRatio to compare in the same space.
    const inZone = (pos: { x: number; y: number }): boolean => {
      const zone = dropZoneRef.current;
      if (!zone) return false;
      return physicalPointInRect(pos, zone.getBoundingClientRect(), window.devicePixelRatio);
    };
    const p = getCurrentWebview().onDragDropEvent((e) => {
      if (cancelled) return;
      if (e.payload.type === "enter") {
        dragHasPayloadRef.current = e.payload.paths.some(isPayloadPath);
        setDropActive(
          dragHasPayloadRef.current && inZone(e.payload.position),
        );
      } else if (e.payload.type === "over") {
        // "over" has no paths; reuse the flag captured on enter. Highlight only
        // while actually hovering the zone with a payload-bearing drag.
        setDropActive(
          dragHasPayloadRef.current && inZone(e.payload.position),
        );
      } else if (e.payload.type === "leave") {
        dragHasPayloadRef.current = false;
        setDropActive(false);
      } else if (e.payload.type === "drop") {
        setDropActive(false);
        dragHasPayloadRef.current = false;
        // Only OUR zone's drops build a playlist — a drop elsewhere on the
        // window is someone else's concern (or nobody's).
        if (inZone(e.payload.position)) createFromPaths(e.payload.paths);
      }
    });
    p.then((fn) => {
      if (cancelled) safeUnlisten(fn);
      else unlisten = fn;
    }).catch(() => {});
    return () => {
      cancelled = true;
      if (unlisten) safeUnlisten(unlisten);
    };
  }, [createFromPaths]);

  const handleFromFiles = async () => {
    const picked = await pickPaths({
      purpose: "payloads",
      filters: [
        { name: "Payload", extensions: ["elf", "bin", "js", "lua", "jar"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    createFromPaths(picked);
  };

  const handleNew = () => {
    // window.prompt doesn't work in Tauri webview by default — clicking
    // it returns null silently. Skip the modal entirely: create with
    // an auto-numbered default name and let users rename inline by
    // clicking the title in the card header. Quicker UX too — common
    // case is "make a playlist, drop steps in", renaming is rare.
    const baseName = tr("playlist_default_name", undefined, "New playlist");
    const existing = new Set(playlists.map((p) => p.name));
    let n = playlists.length + 1;
    let candidate = `${baseName} ${n}`;
    while (existing.has(candidate)) {
      n += 1;
      candidate = `${baseName} ${n}`;
    }
    createPlaylist(candidate);
  };

  const isBusy = runStatus.kind === "running" || runStatus.kind === "sleeping";

  // Most-recently-run playlists for the quick-access strip. lastRunAt is
  // stamped on every run() start, so this surfaces "the ones you actually
  // use" without the user scrolling the full list. Cap at 5 so the strip
  // stays one tidy row.
  const recentlyRun = playlists
    .filter((p) => typeof p.lastRunAt === "number")
    .sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0))
    .slice(0, 5);

  return (
    <section className="mt-8 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] p-5">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <ListPlus size={14} />
            {tr("playlists_title", undefined, "Playlists")}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--color-muted)]">
            {tr(
              "playlists_description",
              undefined,
              "Send a sequence of payloads with sleeps between each — useful for scripted boot orders (loader → patches → launcher).",
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isBusy && (
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Square size={12} />}
              onClick={() => stop(host)}
            >
              {tr("playlist_stop", undefined, "Stop run")}
            </Button>
          )}
          <BrowseButton
            purpose="payloads"
            mode="file"
            remote
            icon={<FilePlus size={12} />}
            filters={[
              { name: "Payload", extensions: ["elf", "bin", "js", "lua", "jar"] },
              { name: "All files", extensions: ["*"] },
            ]}
            disabled={isBusy}
            tooltip={
              isAndroid()
                ? tr(
                    "playlist_from_file_title_android",
                    undefined,
                    "Pick a payload to start a playlist (add more with Add step)",
                  )
                : tr(
                    "playlist_from_files_title",
                    undefined,
                    "Pick one or more payloads to make a playlist",
                  )
            }
            label={
              isAndroid()
                ? tr("playlist_from_file_android", undefined, "From a file…")
                : tr("playlist_from_files", undefined, "From files…")
            }
            onMainClick={() => void handleFromFiles()}
            onPick={(p) => createFromPaths([p])}
          />
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<Upload size={12} />}
            onClick={() => void importPlaylists()}
            disabled={isBusy}
            title={tr(
              "playlists_import_title_v2",
              undefined,
              "Add playlists from a file someone exported",
            )}
          >
            {tr("playlists_import", undefined, "Import…")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<Download size={12} />}
            onClick={() => void exportPlaylists()}
            disabled={playlists.length === 0}
            title={tr(
              "playlists_export_title_v2",
              undefined,
              "Save every playlist and the auto-loader choice to one file to share",
            )}
          >
            {tr("playlists_export", undefined, "Export…")}
          </Button>
          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              void file
                .text()
                .then(applyImport)
                .catch((err) => setShareMsg({ ok: false, text: err instanceof Error ? err.message : String(err) }));
            }}
          />
          <Button
            variant="primary"
            size="sm"
            leftIcon={<Plus size={12} />}
            onClick={handleNew}
            disabled={isBusy}
          >
            {tr("playlist_new", undefined, "New playlist")}
          </Button>
        </div>
      </header>
      {shareMsg && (
        <p
          className={`mb-3 text-xs ${shareMsg.ok ? "text-[var(--color-muted)]" : "text-[var(--color-bad)]"}`}
          role={shareMsg.ok ? "status" : "alert"}
        >
          {shareMsg.text}
        </p>
      )}

      {/* Drag-to-create zone (desktop). Drop one or more payloads to spin up
          a playlist; auto-detected by extension, so a stray .pkg or folder
          in the selection is simply ignored. */}
      {!isMobile() && (
        <div
          ref={dropZoneRef}
          data-own-drop=""
          className={`mb-4 rounded-[var(--radius-field)] border-2 border-dashed p-3 text-center text-xs transition-colors ${
            dropActive
              ? "border-[var(--color-accent)] bg-[var(--color-surface-3)]"
              : "border-[var(--color-border)] text-[var(--color-muted)]"
          }`}
        >
          {tr(
            "playlist_drop_hint",
            undefined,
            "Drag one or more payloads here to create a playlist",
          )}
        </div>
      )}

      <RunStatusBanner host={host} />

      <AutoLoaderCard />

      {recentlyRun.length > 0 && (
        <div className="mb-4">
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--color-muted)]">
            <Clock size={12} />
            {tr("playlists_recently_run", undefined, "Recently run")}
          </div>
          <div className="flex flex-wrap gap-2">
            {recentlyRun.map((p) => {
              const canQuickRun =
                p.steps.length > 0 && !!host?.trim() && !isBusy;
              return (
                <div
                  key={p.id}
                  className="flex items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] py-1 ps-3 pe-1 text-xs"
                >
                  <span className="max-w-[12rem] truncate font-medium">
                    {p.name}
                  </span>
                  <span className="text-xs text-[var(--color-muted)] tabular-nums">
                    {formatAgo(p.lastRunAt ?? 0)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void run(p.id, host.trim(), port)}
                    disabled={!canQuickRun}
                    title={
                      !host?.trim()
                        ? tr(
                            "playlist_need_host",
                            undefined,
                            "Set a PS5 IP at the top of the screen first",
                          )
                        : p.steps.length === 0
                          ? tr(
                              "playlist_need_steps",
                              undefined,
                              "Add at least one step",
                            )
                          : tr(
                              "playlist_run_tooltip",
                              { name: p.name },
                              'Run "{name}"',
                            )
                    }
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--color-accent)] hover:bg-[var(--color-surface-3)] disabled:opacity-40"
                  >
                    <Play size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {playlists.length === 0 && (
        <div className="rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] p-4 text-center text-xs text-[var(--color-muted)]">
          {tr(
            "playlists_empty",
            undefined,
            "No playlists yet. Create one to script a boot sequence.",
          )}
        </div>
      )}

      <div className="grid gap-3">
        {playlists.map((p, i) => (
          <PlaylistCard
            key={p.id}
            playlist={p}
            host={host}
            port={port}
            anyRunning={isBusy}
            index={i}
            total={playlists.length}
          />
        ))}
      </div>
    </section>
  );
}

/**
 * Auto-loader config card. One playlist that runs by itself whenever any
 * console's helper payload becomes ready — covers "after first-time setup"
 * and "on reconnect" with a single edge (see AppShell's status poller). The
 * trigger lives in AppShell; this card is just the enable toggle + picker.
 */
function AutoLoaderCard() {
  const tr = useTr();
  const autoLoader = usePayloadPlaylistsStore((s) => s.autoLoader);
  const playlists = usePayloadPlaylistsStore((s) => s.playlists);
  const setAutoLoader = usePayloadPlaylistsStore((s) => s.setAutoLoader);
  const activeConsoleId = useRosterStore((s) => s.active_id);

  const selected = autoLoader.playlistId
    ? playlists.find((p) => p.id === autoLoader.playlistId)
    : undefined;
  // "Armed" = enabled AND it will actually do something. The icon lights up
  // only when armed so the state is legible at a glance.
  const armed = autoLoader.enabled && !!selected && selected.steps.length > 0;
  // Enabled but inert — surface why so the toggle doesn't look broken.
  const warn = autoLoader.enabled && (!selected || selected.steps.length === 0);

  return (
    <div className="mb-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          <Zap
            size={14}
            className={`mt-0.5 shrink-0 ${
              armed ? "text-[var(--color-accent)]" : "text-[var(--color-muted)]"
            }`}
          />
          <div className="min-w-0">
            <div className="text-xs font-semibold">
              {tr("autoloader_title_v2", undefined, "Playlist on connect")}
            </div>
            <p className="mt-0.5 text-xs text-[var(--color-muted)]">
              {tr(
                "autoloader_description",
                undefined,
                "Automatically run a playlist whenever a PS5's helper becomes ready — after first-time setup or a reconnect.",
              )}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={autoLoader.playlistId ?? ""}
            onChange={(e) =>
              setAutoLoader({ playlistId: e.target.value || null })
            }
            block={false}
            className="min-w-[min(100%,10rem)] text-xs"
          >
            <option value="">
              {tr("autoloader_pick", undefined, "Choose playlist…")}
            </option>
            {playlists.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Toggle
            checked={autoLoader.enabled}
            onChange={(checked) => setAutoLoader({ enabled: checked })}
            label={tr("autoloader_enable", undefined, "Enable")}
            className="shrink-0 text-xs font-medium"
          />
        </div>
      </div>
      {/* Bring-up playlist: the PRE-helper chain (kernel-R/W payload, SMP, …)
          that "Quick bring-up" (Connection screen) runs before sending the
          helper. Separate from the auto-loader's post-helper playlist above. */}
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        <span className="text-[var(--color-muted)]">
          {tr(
            "autoloader_bringup_label_ps5",
            undefined,
            "Bring-up playlist for this PS5 (kernel R/W, SMP):",
          )}
        </span>
        {/* The selected console's own choice: payloads depend on its firmware. */}
        <BringUpPlaylistSelect consoleId={activeConsoleId} compact />
      </div>
      {warn && (
        <div className="mt-2 text-xs text-[var(--color-warn)]">
          {!selected
            ? tr(
                "autoloader_warn_none_v2",
                undefined,
                "Pick a playlist to run on connect.",
              )
            : tr(
                "autoloader_warn_empty",
                undefined,
                "The chosen playlist has no steps yet.",
              )}
        </div>
      )}
    </div>
  );
}

function RunStatusBanner({ host }: { host: string }) {
  const tr = useTr();
  const runStatus = usePayloadPlaylistsStore((s) => runStatusForHost(s, host));
  const playlists = usePayloadPlaylistsStore((s) => s.playlists);
  // Pull `now` out of state so the 250 ms tick re-renders the banner
  // without calling `Date.now()` during render (lint forbids — render
  // must be a pure function of props/state). The tick effect updates
  // state with the current wall-clock; everything below is then a
  // pure function of that snapshot.
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (runStatus.kind !== "sleeping") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [runStatus.kind]);

  if (runStatus.kind === "idle") return null;
  const playlist = playlists.find(
    (p) => "playlistId" in runStatus && p.id === runStatus.playlistId,
  );
  const name = playlist?.name ?? "playlist";

  if (runStatus.kind === "running") {
    const step = playlist?.steps[runStatus.stepIndex];
    return (
      <div className="mb-3 flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--color-accent)] bg-[var(--color-surface)] p-3 text-xs">
        <Spinner size={14} tone="accent" />
        <span className="font-medium">{name}</span>
        <ConsoleChip addr={runStatus.host} />
        <span className="text-[var(--color-muted)]">
          {tr(
            "playlist_status_running",
            {
              index: runStatus.stepIndex + 1,
              total: playlist?.steps.length ?? 0,
            },
            "Sending step {index} of {total}",
          )}
          {step ? `: ${basename(step.path)}` : ""}
        </span>
      </div>
    );
  }

  if (runStatus.kind === "sleeping") {
    const elapsed = now - runStatus.sleepStartedAtMs;
    const remaining = Math.max(0, runStatus.sleepDurationMs - elapsed);
    return (
      <div className="mb-3 flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--color-accent)] bg-[var(--color-surface)] p-3 text-xs">
        <Clock size={14} className="text-[var(--color-accent)]" />
        <span className="font-medium">{name}</span>
        <ConsoleChip addr={runStatus.host} />
        <span className="text-[var(--color-muted)]">
          {tr(
            "playlist_status_sleeping",
            { remaining: Math.ceil(remaining / 1000) },
            "Sleeping {remaining}s before next step…",
          )}
        </span>
      </div>
    );
  }

  if (runStatus.kind === "done") {
    const hasFailures = runStatus.failureCount > 0;
    return (
      <div
        className={`mb-3 rounded-[var(--radius-field)] border p-2 text-xs ${
          hasFailures
            ? "border-[var(--color-warn)] bg-[var(--color-surface)]"
            : "border-[var(--color-good)] bg-[var(--color-surface)]"
        }`}
      >
        <div className="flex items-center gap-2">
          {hasFailures ? (
            <XCircle size={14} className="text-[var(--color-warn)]" />
          ) : (
            <CheckCircle2 size={14} className="text-[var(--color-good)]" />
          )}
          <span className="font-medium">{name}</span>
          <span className="text-[var(--color-muted)]">
            {tr(
              "playlist_status_done",
              { ok: runStatus.successCount, fail: runStatus.failureCount },
              "Done — {ok} sent, {fail} failed",
            )}
          </span>
        </div>
        {/* Per-step failures: surfaced when continueOnFailure=true and
            anything broke. Without this, users only see "N failed"
            and have to dig through logs to figure out which step. */}
        {hasFailures && runStatus.failures.length > 0 && (
          <ul className="mt-1.5 space-y-0.5 ps-6 font-mono text-xs text-[var(--color-warn)]">
            {runStatus.failures.map((f) => (
              <li key={f.stepIndex} className="break-all">
                {tr(
                  "playlist_failed_step_line",
                  { step: f.stepIndex + 1, error: f.error },
                  "Step {step}: {error}",
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className="mb-3">
      <ErrorCard
        title={name}
        detail={tr(
          "playlist_status_failed",
          { step: runStatus.stepIndex + 1, error: runStatus.error },
          "Step {step} failed: {error}",
        )}
      />
    </div>
  );
}

function PlaylistCard({
  playlist,
  host,
  port,
  anyRunning,
  index,
  total,
}: {
  playlist: Playlist;
  host: string;
  port: number;
  anyRunning: boolean;
  index: number;
  total: number;
}) {
  const tr = useTr();
  const renamePlaylist = usePayloadPlaylistsStore((s) => s.renamePlaylist);
  const deletePlaylist = usePayloadPlaylistsStore((s) => s.deletePlaylist);
  const movePlaylistUp = usePayloadPlaylistsStore((s) => s.movePlaylistUp);
  const movePlaylistDown = usePayloadPlaylistsStore((s) => s.movePlaylistDown);
  const setContinueOnFailure = usePayloadPlaylistsStore(
    (s) => s.setContinueOnFailure,
  );
  const addStep = usePayloadPlaylistsStore((s) => s.addStep);
  const removeStep = usePayloadPlaylistsStore((s) => s.removeStep);
  const moveStepUp = usePayloadPlaylistsStore((s) => s.moveStepUp);
  const moveStepDown = usePayloadPlaylistsStore((s) => s.moveStepDown);
  const updateStep = usePayloadPlaylistsStore((s) => s.updateStep);
  const run = usePayloadPlaylistsStore((s) => s.run);
  const runStatus = usePayloadPlaylistsStore((s) => runStatusForHost(s, host));

  const isThisRunning =
    (runStatus.kind === "running" || runStatus.kind === "sleeping") &&
    "playlistId" in runStatus &&
    runStatus.playlistId === playlist.id;
  const activeStepIndex =
    isThisRunning && "stepIndex" in runStatus ? runStatus.stepIndex : -1;

  // Inline rename: click the name to swap into an editable input,
  // commit on blur or Enter, cancel on Escape. Avoids window.prompt
  // (broken in Tauri webview) and keeps the rename gesture in-place.
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(playlist.name);
  const renameRef = useRef<HTMLInputElement | null>(null);

  // Custom delete-confirm modal — Tauri webview also no-ops
  // window.confirm, so we render an in-tree confirmation dialog.
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  useEffect(() => {
    if (renaming) {
      setDraftName(playlist.name);
      // Defer focus until after the input renders.
      requestAnimationFrame(() => {
        renameRef.current?.focus();
        renameRef.current?.select();
      });
    }
  }, [renaming, playlist.name]);

  const commitRename = () => {
    const trimmed = draftName.trim();
    if (trimmed.length > 0 && trimmed !== playlist.name) {
      renamePlaylist(playlist.id, trimmed);
    }
    setRenaming(false);
  };

  const handleAddStep = async () => {
    // Multi-select: pick several payloads at once and append them all as
    // steps (each with no post-send sleep — the user tunes timing after).
    const picked = await pickPaths({
      purpose: "payloads",
      filters: [
        { name: "Payload", extensions: ["elf", "bin", "js", "lua", "jar"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    for (const path of picked) addStep(playlist.id, { path, sleepMs: 0 });
  };

  /** Turn a repo step into a file step for a file the user picks (its wait, address and port
   *  stay). */
  const chooseStepFile = async (index: number) => {
    const [path] = await pickPaths({
      purpose: "payloads",
      filters: [
        { name: "Payload", extensions: ["elf", "bin", "js", "lua", "jar"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (path) updateStep(playlist.id, index, { path, payloadId: undefined, payloadLabel: undefined });
  };

  // #900: steps stored on the PS5 (an engine that can read them there) or on a saved share.
  const [canFromPs5, setCanFromPs5] = useState(false);
  useEffect(() => {
    let live = true;
    void engineCaps().then((c) => {
      if (live) setCanFromPs5(c.payloadConsolePath);
    });
    return () => {
      live = false;
    };
  }, []);
  const [ps5PickerOpen, setPs5PickerOpen] = useState(false);
  const [shareMenuOpen, setShareMenuOpen] = useState(false);
  const shareMenuRef = useRef<HTMLDivElement | null>(null);
  const connections = useConnectionsStore((s) => s.connections);
  const connectionsLoaded = useConnectionsStore((s) => s.loaded);
  const connectionStatus = useConnectionsStore((s) => s.status);
  const loadConnections = useConnectionsStore((s) => s.load);
  const navigate = useNavigate();
  useEffect(() => {
    if (shareMenuOpen && !connectionsLoaded) void loadConnections().catch(() => {});
  }, [shareMenuOpen, connectionsLoaded, loadConnections]);
  useEffect(() => {
    if (!shareMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (shareMenuRef.current && !shareMenuRef.current.contains(e.target as Node)) setShareMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setShareMenuOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [shareMenuOpen]);
  const addFromShare = async (connectionId: string) => {
    setShareMenuOpen(false);
    const picked = await pickPaths({
      mode: "file",
      filters: [
        { name: "Payload", extensions: ["elf", "bin", "js", "lua", "jar"] },
        { name: "All files", extensions: ["*"] },
      ],
      source: { connectionId },
    });
    for (const path of picked) addStep(playlist.id, { path, sleepMs: 0 });
  };

  const canRun = playlist.steps.length > 0 && !!host?.trim() && !anyRunning;

  return (
    <article className="rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {/* Reorder this playlist within the list. Mirrors the per-step
              up/down controls; persisted order survives a restart. */}
          <div className="flex shrink-0 items-center">
            <button
              type="button"
              onClick={() => movePlaylistUp(playlist.id)}
              disabled={anyRunning || index === 0}
              aria-label={tr("playlist_move_up", undefined, "Move playlist up")}
              className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
              title={tr("playlist_move_up", undefined, "Move playlist up")}
            >
              <ArrowUp size={12} />
            </button>
            <button
              type="button"
              onClick={() => movePlaylistDown(playlist.id)}
              disabled={anyRunning || index === total - 1}
              aria-label={tr("playlist_move_down", undefined, "Move playlist down")}
              className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
              title={tr("playlist_move_down", undefined, "Move playlist down")}
            >
              <ArrowDown size={12} />
            </button>
          </div>
          {renaming ? (
            <input
              ref={renameRef}
              value={draftName}
              aria-label={tr("playlist_rename_label", undefined, "Playlist name")}
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setRenaming(false);
                }
              }}
              className="rounded-full border border-[var(--color-accent)] bg-[var(--color-surface)] px-2 py-0.5 text-sm font-semibold outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => setRenaming(true)}
              disabled={anyRunning}
              className="flex items-center gap-1 text-sm font-semibold hover:text-[var(--color-accent)] disabled:opacity-60"
              title={tr(
                "playlist_rename_tooltip",
                undefined,
                "Click to rename",
              )}
            >
              <span className="truncate">{playlist.name}</span>
              <Pencil
                size={11}
                className="opacity-0 transition-opacity group-hover:opacity-60"
              />
            </button>
          )}
          <span className="text-xs text-[var(--color-muted)]">
            ·{" "}
            {tr(
              "playlist_step_count",
              { count: playlist.steps.length },
              `${playlist.steps.length} step${playlist.steps.length === 1 ? "" : "s"}`,
            )}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Toggle
            checked={playlist.continueOnFailure}
            onChange={(checked) =>
              setContinueOnFailure(playlist.id, checked)
            }
            disabled={anyRunning}
            label={tr(
              "playlist_continue_on_failure",
              undefined,
              "Continue on failure",
            )}
            className="text-xs text-[var(--color-muted)]"
          />
          <Button
            variant="primary"
            size="sm"
            leftIcon={<Play size={12} />}
            onClick={() => void run(playlist.id, host.trim(), port)}
            disabled={!canRun}
            title={
              !host?.trim()
                ? tr(
                    "playlist_need_host",
                    undefined,
                    "Set a PS5 IP at the top of the screen first",
                  )
                : playlist.steps.length === 0
                  ? tr(
                      "playlist_need_steps",
                      undefined,
                      "Add at least one step",
                    )
                  : tr(
                      "playlist_run_tooltip",
                      { name: playlist.name },
                      'Run "{name}"',
                    )
            }
          >
            {tr("playlist_run", undefined, "Run")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<Trash2 size={12} />}
            onClick={() => setConfirmingDelete(true)}
            disabled={anyRunning}
            title={tr(
              "playlist_delete_tooltip",
              undefined,
              "Delete this playlist",
            )}
          >
            {tr("delete", undefined, "Delete")}
          </Button>
        </div>
      </header>

      {confirmingDelete && (
        <Modal
          open
          onClose={() => setConfirmingDelete(false)}
          role="alertdialog"
          size="md"
          title={tr(
            "playlist_delete_title",
            { name: playlist.name },
            'Delete "{name}"?',
          )}
          footer={
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmingDelete(false)}
              >
                {tr("cancel", undefined, "Cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  setConfirmingDelete(false);
                  deletePlaylist(playlist.id);
                }}
              >
                {tr("delete", undefined, "Delete")}
              </Button>
            </>
          }
          bodyClassName=""
        >
          <p className="p-5 text-xs text-[var(--color-muted)]">
            {tr(
              "playlist_delete_body",
              undefined,
              "This removes the playlist and all its steps. The payload files on disk are not touched.",
            )}
          </p>
        </Modal>
      )}

      {playlist.steps.length === 0 ? (
        <div className="rounded-[var(--radius-field)] border border-dashed border-[var(--color-border)] p-3 text-center text-xs text-[var(--color-muted)]">
          {tr(
            "playlist_no_steps",
            undefined,
            "No steps yet. Add a payload below.",
          )}
        </div>
      ) : (
        <ol className="grid gap-1.5">
          {playlist.steps.map((step, i) => (
            <li
              key={`${step.path}-${i}`}
              // sm:flex-wrap (not just flex-row): at a large Text size the
              // fixed-width ip/port/sleep controls grow and used to crush the
              // step path to 0px on one nowrap line. Allowing the row to wrap
              // — with a floored path min-width below — drops the controls to
              // their own line instead, keeping the payload path visible.
              className={`flex flex-col gap-2 rounded-[var(--radius-field)] border p-2 text-xs sm:flex-row sm:flex-wrap sm:items-center ${
                i === activeStepIndex
                  ? "border-[var(--color-accent)] bg-[var(--color-surface-2)]"
                  : "border-[var(--color-border)] bg-[var(--color-surface-2)]"
              }`}
            >
              {/* Status + index + path. On phones this is its own line so
                  the fixed-width controls below can wrap underneath instead
                  of pushing the row off-screen. */}
              <div className="flex min-w-0 items-center gap-2 sm:min-w-[12rem] sm:flex-1">
                <StepStatusIcon
                  index={i}
                  activeIndex={activeStepIndex}
                  isRunning={isThisRunning}
                />
                <span className="shrink-0 font-mono text-xs text-[var(--color-muted)] tabular-nums">
                  {String(i + 1).padStart(2, "0")}
                </span>
                {step.payloadId ? (
                  // Repo-sourced step (#129, from before the app stopped downloading payloads):
                  // it sends the copy saved in the app's library. Choose file turns it into a
                  // file step, the way to run it when there is no saved copy.
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <Badge tone="neutral" variant="outline">
                      {tr("playlist_step_repo_badge", undefined, "Repo")}
                    </Badge>
                    <span
                      className="min-w-0 flex-1 truncate text-xs"
                      title={tr(
                        "playlist_step_saved_hint_v2",
                        { name: step.payloadLabel || step.payloadId },
                        `Sends the copy of ${step.payloadLabel || step.payloadId} saved on this computer. If there's none, download it in Payloads › Library, or choose a file.`,
                      )}
                    >
                      {step.payloadLabel || step.payloadId}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      leftIcon={<FolderOpen size={12} />}
                      onClick={() => void chooseStepFile(i)}
                      disabled={anyRunning}
                    >
                      {tr("first_run_choose_file", undefined, "Choose file…")}
                    </Button>
                  </div>
                ) : consolePathOf(step.path) ? (
                  // #900: a payload stored on the PS5 the playlist runs on.
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <Badge tone="neutral" variant="outline">
                      {tr("playlist_step_ps5_badge", undefined, "PS5")}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={consolePathOf(step.path) ?? ""}>
                      {consolePathOf(step.path)}
                    </span>
                  </div>
                ) : isRemotePath(step.path) ? (
                  // #900: a payload on a saved network share, shown by the share's name.
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <Badge tone="neutral" variant="outline">
                      {tr("playlist_step_share_badge", undefined, "Share")}
                    </Badge>
                    <PathLabel path={step.path} className="min-w-0 flex-1 font-mono text-xs" />
                  </div>
                ) : (
                  <div className="min-w-0 flex-1 truncate font-mono text-xs">
                    {step.path}
                  </div>
                )}
              </div>
              {/* Per-step ip/port/sleep overrides + reorder/remove. Wraps on
                  narrow viewports; single trailing row on sm+. */}
              <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                {/* Per-step IP override. Empty = use the playlist-wide
                  IP entered above. Useful for sequences targeting
                  multiple PS5s (push a loader to dev kit, push
                  harness to test kit). */}
                <label className="flex shrink-0 items-center gap-1 text-xs text-[var(--color-muted)]">
                  {tr("playlist_step_ip", undefined, "ip")}
                  <input
                    type="text"
                    value={step.ip ?? ""}
                    placeholder={tr(
                      "playlist_step_ip_placeholder",
                      undefined,
                      "default",
                    )}
                    inputMode="url"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) =>
                      updateStep(playlist.id, i, {
                        ip: e.target.value.trim(),
                      })
                    }
                    disabled={anyRunning}
                    className="w-28 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-1 py-0.5 text-xs"
                  />
                </label>
                {/* Per-step port override. Empty / 0 = use the
                  playlist-wide port (default 9021). */}
                <label className="flex shrink-0 items-center gap-1 text-xs text-[var(--color-muted)]">
                  {tr("playlist_step_port", undefined, "port")}
                  <input
                    type="number"
                    min={0}
                    max={65535}
                    step={1}
                    value={step.port ?? ""}
                    placeholder={tr(
                      "playlist_step_port_placeholder",
                      undefined,
                      "default",
                    )}
                    inputMode="numeric"
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      const n =
                        raw === "" ? 0 : Math.max(0, Math.floor(Number(raw)));
                      updateStep(playlist.id, i, {
                        port: Number.isFinite(n) && n > 0 ? n : undefined,
                      });
                    }}
                    disabled={anyRunning}
                    className="input w-16! px-2! py-0.5! text-end text-xs! tabular-nums"
                  />
                </label>
                <label className="flex shrink-0 items-center gap-1 text-xs text-[var(--color-muted)]">
                  {tr("playlist_step_sleep", undefined, "sleep")}
                  <input
                    type="number"
                    min={0}
                    step={100}
                    value={step.sleepMs}
                    inputMode="numeric"
                    onChange={(e) =>
                      updateStep(playlist.id, i, {
                        sleepMs: sanitiseSleepMs(e.target.value),
                      })
                    }
                    disabled={anyRunning}
                    className="w-16 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-1 py-0.5 text-end text-xs tabular-nums"
                  />
                  <span>ms</span>
                </label>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => moveStepUp(playlist.id, i)}
                    disabled={anyRunning || i === 0}
                    aria-label={tr("playlist_step_up", undefined, "Move up")}
                    className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
                    title={tr("playlist_step_up", undefined, "Move up")}
                  >
                    <ArrowUp size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveStepDown(playlist.id, i)}
                    disabled={anyRunning || i === playlist.steps.length - 1}
                    aria-label={tr("playlist_step_down", undefined, "Move down")}
                    className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
                    title={tr("playlist_step_down", undefined, "Move down")}
                  >
                    <ArrowDown size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeStep(playlist.id, i)}
                    disabled={anyRunning}
                    aria-label={tr("playlist_step_remove", undefined, "Remove step")}
                    className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-bad)] hover:text-[var(--color-accent-contrast)] disabled:opacity-30"
                    title={tr("playlist_step_remove", undefined, "Remove step")}
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}

      <div className="mt-2 flex flex-wrap justify-end gap-2">
        {canFromPs5 && (
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<HardDrive size={12} />}
            onClick={() => setPs5PickerOpen(true)}
            disabled={anyRunning || !host?.trim()}
            title={
              !host?.trim()
                ? tr("playlist_need_host", undefined, "Set a PS5 IP at the top of the screen first")
                : tr(
                    "playlist_add_from_ps5_title",
                    undefined,
                    "Add a payload stored on the PS5. It is read from the console the playlist runs on.",
                  )
            }
          >
            {tr("playlist_add_from_ps5", undefined, "Add from the PS5…")}
          </Button>
        )}
        <div ref={shareMenuRef} className="relative">
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<Server size={12} />}
            onClick={() => setShareMenuOpen((v) => !v)}
            disabled={anyRunning}
            aria-haspopup="menu"
            aria-expanded={shareMenuOpen}
            title={tr(
              "playlist_add_from_share_title",
              undefined,
              "Add a payload from a saved network share. It is copied from the share each time the playlist runs.",
            )}
          >
            {tr("playlist_add_from_share", undefined, "Add from a network share…")}
          </Button>
          {shareMenuOpen && (
            <BrowseMenu
              connections={connections}
              status={connectionStatus}
              local={false}
              onLocal={() => setShareMenuOpen(false)}
              onPickServer={(id) => void addFromShare(id)}
              onAdd={() => {
                setShareMenuOpen(false);
                navigate("/shared-folders?add=1");
              }}
            />
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<FolderOpen size={12} />}
          onClick={handleAddStep}
          disabled={anyRunning}
        >
          {tr("playlist_add_step", undefined, "Add step")}
        </Button>
      </div>
      {ps5PickerOpen && (
        <ConsolePayloadPicker
          open
          host={host}
          onClose={() => setPs5PickerOpen(false)}
          onPick={(path) => {
            setPs5PickerOpen(false);
            addStep(playlist.id, { path: consoleStepPath(path), sleepMs: 0 });
          }}
        />
      )}

    </article>
  );
}

function StepStatusIcon({
  index,
  activeIndex,
  isRunning,
}: {
  index: number;
  activeIndex: number;
  isRunning: boolean;
}) {
  if (!isRunning || activeIndex < 0) {
    return (
      <CircleDashed size={14} className="shrink-0 text-[var(--color-muted)]" />
    );
  }
  if (index < activeIndex) {
    return (
      <CheckCircle2 size={14} className="shrink-0 text-[var(--color-good)]" />
    );
  }
  if (index === activeIndex) {
    return (
      <Spinner
        size={14}
        tone="accent"
        className="shrink-0"
      />
    );
  }
  return (
    <CircleDashed size={14} className="shrink-0 text-[var(--color-muted)]" />
  );
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}
