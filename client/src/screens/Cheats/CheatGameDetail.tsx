import { formatDate } from "../../lib/formatDate";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, Download, Trash2 } from "lucide-react";

import {
  Button,
  Callout,
  ErrorCard,
  GameIcon,
  PlatformBadge,
  Spinner,
  Toggle,
} from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import {
  cheatsGet,
  cheatsDelete,
  cheatsDeleteFile,
  cheatsReposDownload,
  cheatsToggle,
  type AppInfoDetails,
  type CheatMod,
  type CheatRepoEntry,
} from "../../api/ps5";
import { hostOf } from "../../lib/addr";
import { groupCheats, type CheatFileInfo, type CheatGroup } from "../../lib/cheatFiles";
import { formatBytes } from "../../lib/format";
import { humanizePs5Error } from "../../lib/humanizeError";
import { hasVersionMatch, rankCheatFiles, sameVersion, type CheatGame } from "../../lib/cheatGames";
import { platformForTitleId } from "../../lib/titleDetails";
import { useTr } from "../../state/lang";
import { afterToggle, anyWaiting, codeCheatText } from "./cheatApplied";
import { CheatAppliedLine } from "./CheatAppliedLine";
import { useWaitingPoll } from "./waitingPoll";
import { lockedOff, versionLocks } from "./versionLock";
import { beginTask } from "../../state/trackTask";
import { useToast } from "../../state/toasts";

/** Where a repo keeps its files, in words. */
function sourceName(repoId: string): string {
  if (repoId === "etahen") return "etaHEN";
  if (repoId === "henmix") return "HENmix";
  if (repoId === "psgamepatch") return "PS-Game-Patch";
  return repoId;
}

/** "2026-09-29 02:22:46.000" → the viewer's local date. appinfo.db stores
 *  UTC without a zone marker. */
function formatDbDate(v: string | null): string | null {
  if (!v) return null;
  const d = new Date(v.replace(" ", "T").replace(/\.\d+$/, "") + "Z");
  return Number.isNaN(d.getTime()) ? v : formatDate(d, "date");
}

/** One game: who it is, the cheats on the console to switch on, and the
 *  cheats in the collection to download — in the order a player needs them. */
export function CheatGameDetail({
  host,
  addr,
  game,
  details,
  codeAllowed,
  onChanged,
  onBack,
}: {
  host: string;
  addr: string;
  game: CheatGame;
  details: AppInfoDetails | null | undefined;
  /** "Allow cheats that change program code" on this PS5 (absent: it has no such setting). */
  codeAllowed?: boolean;
  onChanged: () => Promise<void> | void;
  onBack: () => void;
}) {
  const tr = useTr();
  const { toast } = useToast();
  const { confirm, dialog } = useConfirm();
  const [mods, setMods] = useState<CheatMod[]>([]);
  const [modsLoading, setModsLoading] = useState(false);
  /** Absent: the helper can't remove one file. */
  const [cheatFiles, setCheatFiles] = useState<CheatFileInfo[] | undefined>();
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toggling, setToggling] = useState<ReadonlySet<number>>(new Set());
  const [downloading, setDownloading] = useState<string | null>(null);
  const [fetched, setFetched] = useState<Set<string>>(new Set());

  const version = details?.version ?? null;
  const files = useMemo(() => rankCheatFiles(game.available, version), [game.available, version]);
  const noMatch = !!version && files.length > 0 && !hasVersionMatch(files, version);
  const platform = platformForTitleId(game.titleId);

  const loadMods = useCallback(async () => {
    if (!game.downloaded) {
      setMods([]);
      setCheatFiles(undefined);
      return;
    }
    setModsLoading(true);
    try {
      const r = await cheatsGet(game.titleId, addr);
      setMods(r.mods ?? []);
      setCheatFiles(r.files);
      setError(r.error ?? null);
    } catch (e) {
      setError(humanizePs5Error(String(e)));
    } finally {
      setModsLoading(false);
    }
  }, [addr, game.titleId, game.downloaded]);

  // The pane is keyed by title id, so `fetched` starts empty per game; it
  // must survive the reload a download triggers, or the file just fetched
  // would offer "Download" again.
  useEffect(() => {
    void loadMods();
  }, [loadMods]);

  // Switched on: the helper tries the running game's refused cheats again, so read how they stand.
  const wasAllowed = useRef(codeAllowed);
  useEffect(() => {
    const before = wasAllowed.current;
    wasAllowed.current = codeAllowed;
    if (codeAllowed && before === false) void loadMods();
  }, [codeAllowed, loadMods]);

  // A cheat waiting for the game to load (#627): read the list again quietly until it applies.
  const waiting = game.running && anyWaiting(mods);
  useWaitingPoll(
    waiting,
    `${game.titleId}@${addr}`,
    () => cheatsGet(game.titleId, addr),
    (r) => setMods(r.mods ?? []),
    () => toggling.size > 0,
  );

  async function download(e: CheatRepoEntry) {
    setDownloading(e.filename);
    setError(null);
    // The download (fetch from the repo, then send to the console) shows in the activity bar.
    const task = beginTask({
      kind: "cheat-download",
      origin: "cheats",
      label: tr("activity_cheat_download_label", { name: game.name }, `Cheats for ${game.name}`),
      detail: e.filename,
      consoleId: addr,
    });
    try {
      const r = await cheatsReposDownload(e.repo_id, e.filename, game.titleId, addr);
      if (!r.ok) {
        const msg = r.error || tr("cheats_download_failed", undefined, "The download didn't finish.");
        task.fail(new Error(msg));
        setError(msg);
        return;
      }
      task.done();
      setFetched((prev) => new Set(prev).add(e.filename));
      toast({
        tone: "success",
        message: tr("cheats_toast_loaded", { name: game.name }, `Cheats loaded for ${game.name}`),
      });
      // The game now has cheats on the console: refresh so the list moves
      // it to "Cheats ready" and its switches appear above.
      await onChanged();
    } catch (err) {
      task.fail(new Error(humanizePs5Error(String(err))));
      setError(humanizePs5Error(String(err)));
    } finally {
      setDownloading(null);
    }
  }

  async function toggle(m: CheatMod) {
    setToggling((prev) => new Set(prev).add(m.index));
    try {
      const r = await cheatsToggle(game.titleId, m.index, !m.on, addr);
      if (!r.ok) {
        setError(codeCheatText(r.err, tr) ?? (r.err || tr("cheats_toggle_failed", undefined, "The PS5 didn't switch that cheat.")));
        // What the console has now (an off that went through but could not be saved is off).
        void cheatsGet(game.titleId, addr)
          .then((x) => setMods(x.mods ?? []))
          .catch(() => {});
        return;
      }
      setMods((prev) => prev.map((x) => (x.index === m.index ? afterToggle(x, !m.on) : x)));
      setError(null);
      // Switching a cheat on also turns the engine on (the payload does it),
      // so let the engine bar catch up.
      if (!m.on) {
        toast({
          tone: "success",
          message: tr("cheats_toast_applied", { name: m.name || `#${m.index}` }, `${m.name || `#${m.index}`} applied`),
        });
        void onChanged();
      }
    } catch (err) {
      setError(humanizePs5Error(String(err)));
    } finally {
      // Only this switch: another one flipped meanwhile is still on its way.
      setToggling((prev) => {
        const next = new Set(prev);
        next.delete(m.index);
        return next;
      });
    }
  }

  async function removeAll() {
    const ok = await confirm({
      title: tr("cheats_remove_title", undefined, "Remove this game's cheats?"),
      message: tr(
        "cheats_remove_body",
        { name: game.name },
        `This deletes every cheat file for ${game.name} from the PS5. You can download them again.`,
      ),
      confirmLabel: tr("cheats_remove", undefined, "Remove"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await cheatsDelete(game.titleId, addr);
      setMods([]);
      await onChanged();
    } catch (err) {
      setError(humanizePs5Error(String(err)));
    }
  }

  /** One file (#1453). The PS5 refuses while its cheats are on in the running game. */
  async function removeFile(g: CheatGroup<CheatMod>) {
    if (!g.file) return;
    const { name } = g.file;
    const areOn = tr("cw_cheats_err_file_on", { name }, "Cheats of {name} are on. Switch them off first, or close the game.");
    if (game.running && g.mods.some((m) => m.on && m.type !== "button")) {
      setError(areOn);
      return;
    }
    const ok = await confirm({
      title: tr("cw_files_smb_remove_title", { name }, "Remove {name}?"),
      message: tr(
        "cw_cheats_file_remove_body",
        undefined,
        "This deletes the cheat file from the PS5. The cheats from your other files stay as they are.",
      ),
      confirmLabel: tr("cheats_remove", undefined, "Remove"),
      destructive: true,
    });
    if (!ok) return;
    setRemoving(name);
    setError(null);
    try {
      const r = await cheatsDeleteFile(game.titleId, name, addr);
      if (r.ok) {
        // It can be downloaded again.
        setFetched((prev) => new Set([...prev].filter((f) => f !== name)));
        await onChanged();
      } else {
        setError(
          r.err === "cheats_on"
            ? areOn
            : tr("cw_cheats_err_file_remove", { name, code: r.err || "?" }, "Could not remove {name} ({code})."),
        );
      }
    } catch (err) {
      setError(humanizePs5Error(String(err)));
    }
    // A switch names its cheat by position, and the positions moved: nothing can be switched until
    // the list is read again.
    try {
      const r = await cheatsGet(game.titleId, addr);
      setMods(r.mods ?? []);
      setCheatFiles(r.files);
    } catch {
      setMods([]);
      setCheatFiles(undefined);
    } finally {
      setRemoving(null);
    }
  }

  const onCount = mods.filter((m) => m.on).length;
  const locks = versionLocks(mods);
  const facts: [string, string | null][] = [
    [tr("cheats_fact_version", undefined, "Version"), version],
    [tr("cheats_fact_size", undefined, "Size"), details?.sizeBytes ? formatBytes(details.sizeBytes) : null],
    [tr("cheats_fact_installed", undefined, "Installed"), formatDbDate(details?.installedAt ?? null)],
    [tr("cheats_fact_last_opened", undefined, "Last opened"), formatDbDate(details?.lastOpenedAt ?? null)],
    [tr("cheats_fact_content_id", undefined, "Content ID"), details?.contentId ?? null],
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <button
        type="button"
        onClick={onBack}
        className="flex items-center gap-1 self-start text-sm text-[var(--color-muted)] hover:text-[var(--color-text)] md:hidden"
      >
        <ArrowLeft size={14} className="rtl:rotate-180" />
        {tr("cheats_back", undefined, "All games")}
      </button>

      {/* Who the game is. */}
      {/* Side by side only from `xl`: this is the right-hand column of a
          two-pane screen, and at 1024 the icon left the text so little room
          that the title stacked a word a line and the game ID broke in two. */}
      <div className="surface-panel !rounded-[var(--radius-card)] flex flex-col gap-4 p-5 xl:flex-row">
        <GameIcon host={hostOf(host)} titleId={game.titleId} size={112} rounded="rounded-2xl" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold [overflow-wrap:anywhere]">{game.name}</h2>
            {platform && <PlatformBadge platform={platform} />}
            {game.running && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--color-good)]/15 px-2 py-0.5 text-xs font-medium text-[var(--color-good)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-good)]" />
                {tr("cheats_badge_playing", undefined, "Playing")}
              </span>
            )}
          </div>
          <div className="mt-0.5 font-mono text-xs text-[var(--color-muted)]">{game.titleId}</div>
          {game.installed ? (
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
              {facts
                .filter(([, v]) => v)
                .map(([k, v]) => (
                  <div key={k} className="min-w-0">
                    <dt className="text-[var(--color-muted)]">{k}</dt>
                    <dd className="truncate font-medium tabular-nums" title={v ?? undefined}>
                      {v}
                    </dd>
                  </div>
                ))}
            </dl>
          ) : (
            <p className="mt-3 text-xs text-[var(--color-muted)]">
              {tr("cheats_not_installed", undefined, "Not installed on this PS5.")}
            </p>
          )}
        </div>
      </div>

      {error && <ErrorCard title={error} />}

      {/* Step: switch cheats on. Only once some are on the console. */}
      {game.downloaded && (
        <section className="surface-panel p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold">
                {tr("cheats_on_ps5", undefined, "Cheats on your PS5")}
              </h3>
              <p className="text-xs text-[var(--color-muted)]">
                {mods.length > 0
                  ? tr(
                      "cheats_on_count",
                      { on: onCount, total: mods.length },
                      `${onCount} of ${mods.length} on`,
                    )
                  : tr("cheats_on_hint", undefined, "Switch on the ones you want.")}
                {game.downloadedVersion &&
                  ` · ${tr("cheats_for_version", { v: game.downloadedVersion }, `for v${game.downloadedVersion}`)}`}
              </p>
            </div>
            <Button variant="ghost" size="sm" leftIcon={<Trash2 size={13} />} onClick={() => void removeAll()}>
              {tr("cheats_remove", undefined, "Remove")}
            </Button>
          </div>

          {/* The console refuses a switch while the game isn't running ("no
              game is currently running"), so say so before anyone tries. */}
          {!game.running && mods.length > 0 && (
            <Callout
              tone="info"
              className="mb-3"
              title={tr("cheats_start_game_title", undefined, "Start the game to switch cheats on")}
            >
              {tr(
                "cheats_start_game_body",
                { name: game.name },
                `The PS5 applies cheats to a running game, so the switches work once ${game.name} is open.`,
              )}
            </Callout>
          )}
          {game.downloadedVersion && version && !sameVersion(game.downloadedVersion, version) && (
            <Callout tone="warn" className="mb-3" title={tr("cheats_version_mismatch_title", undefined, "Made for a different version")}>
              {tr(
                "cheats_version_mismatch_body",
                { cheat: game.downloadedVersion, game: version },
                `These cheats are for v${game.downloadedVersion}, and your game is v${version}. They may do nothing, or crash the game.`,
              )}
            </Callout>
          )}

          {/* A cheat file locked to its game version, and this game is another (#1175). */}
          {!modsLoading && locks.length > 0 && (
            <Callout tone="warn" className="mb-3" title={tr("cheats_version_mismatch_title", undefined, "Made for a different version")}>
              {locks.map((l) => (
                <p key={`${l.made}/${l.have}`}>
                  {tr(
                    "cheats_version_locked",
                    { made: l.made, have: l.have },
                    `Made for version ${l.made}; this PS5 has ${l.have}. Nothing in this cheat file is applied.`,
                  )}
                </p>
              ))}
            </Callout>
          )}

          {modsLoading ? (
            <div className="flex justify-center py-6">
              <Spinner size={20} />
            </div>
          ) : mods.length === 0 && !cheatFiles?.length ? (
            <p className="text-sm text-[var(--color-muted)]">
              {tr("cheats_no_mods_hint", undefined, "This title has no cheat file or it is empty")}
            </p>
          ) : (
            <div className="grid gap-3">
              {groupCheats(mods, cheatFiles).map((g) => (
                // Which file they are from, with its own Remove when it is one of ours.
                <div key={g.file?.name ?? ""} data-cheat-file={g.file?.name}>
                  {g.file && (
                    <div className="mb-1 flex flex-wrap items-center gap-2 border-b border-[var(--color-border)] pb-1">
                      <span className="min-w-0 flex-1 basis-40 text-xs text-[var(--color-muted)] [overflow-wrap:anywhere]">
                        <bdi>{g.file.name}</bdi>
                      </span>
                      {g.file.ours && (
                        <Button
                          variant="ghost"
                          size="sm"
                          leftIcon={removing === g.file.name ? <Spinner size={13} tone="inherit" /> : <Trash2 size={13} />}
                          onClick={() => void removeFile(g)}
                          disabled={removing !== null || toggling.size > 0}
                          aria-label={`${tr("cheats_remove", undefined, "Remove")}: ${g.file.name}`}
                        >
                          {tr("cheats_remove", undefined, "Remove")}
                        </Button>
                      )}
                    </div>
                  )}
                  <ul className="grid gap-1">
                    {g.mods.map((m) => (
                      <li
                        key={m.index}
                        className={`flex items-center gap-2 rounded-[var(--radius-field)] px-3 py-2 ${
                          m.on ? "bg-[var(--color-accent-soft)]" : "hover:bg-[var(--color-surface-2)]"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <Toggle
                            checked={m.on}
                            disabled={toggling.has(m.index) || removing !== null || !game.running || lockedOff(m)}
                            onChange={() => void toggle(m)}
                            label={m.name || tr("cheats_unnamed_mod", { index: m.index }, "Cheat #{index}")}
                            hint={m.desc || undefined}
                          />
                          {game.running && <CheatAppliedLine mod={m} className="mt-0.5" />}
                        </div>
                        {(m.other_version || m.version_locked) && (
                          <span className="shrink-0 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                            {tr("cheats_other_version", undefined, "Other game version")}
                          </span>
                        )}
                        {toggling.has(m.index) && <Spinner size={14} />}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Step: get cheats. */}
      <section className="surface-panel p-5">
        <h3 className="text-sm font-semibold">
          {game.downloaded
            ? tr("cheats_more_title", undefined, "More cheats for this game")
            : tr("cheats_get_title", undefined, "Download cheats")}
        </h3>
        <p className="mb-3 text-xs text-[var(--color-muted)]">
          {tr(
            "cheats_get_hint",
            undefined,
            "Cheats are made for one game version. Pick the one that matches yours.",
          )}
        </p>

        {noMatch && (
          <Callout tone="warn" className="mb-3" title={tr("cheats_no_match_title", { v: version ?? "" }, `Nothing for v${version} yet`)}>
            {tr(
              "cheats_no_match_body",
              undefined,
              "These are for other versions of the game. They usually do nothing, and can crash it.",
            )}
          </Callout>
        )}

        {files.length === 0 ? (
          <p className="text-sm text-[var(--color-muted)]">
            {tr("cheats_none_published", undefined, "Nobody has published cheats for this game yet.")}
          </p>
        ) : (
          <ul className="grid gap-1.5">
            {files.map((e) => {
              const match = sameVersion(e.game_version, version);
              const done = fetched.has(e.filename);
              return (
                <li
                  key={`${e.repo_id}/${e.filename}`}
                  className={`flex flex-wrap items-center gap-3 rounded-[var(--radius-field)] border px-3 py-2 ${
                    match ? "border-[var(--color-good)]/50 bg-[var(--color-good)]/5" : "border-[var(--color-border)]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium tabular-nums">
                        {e.game_version ? `v${e.game_version}` : tr("cheats_any_version", undefined, "Any version")}
                      </span>
                      {match && (
                        <span className="rounded-full bg-[var(--color-good)]/15 px-2 py-0.5 text-[11px] font-medium text-[var(--color-good)]">
                          {tr("cheats_your_version", undefined, "Your version")}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-[var(--color-muted)]" title={e.filename}>
                      {e.format.toUpperCase()} · {sourceName(e.repo_id)} · {e.filename}
                    </div>
                  </div>
                  {done ? (
                    <span className="flex items-center gap-1.5 text-sm font-medium text-[var(--color-good)]">
                      <CheckCircle2 size={15} />
                      {tr("cheats_downloaded", undefined, "Downloaded")}
                    </span>
                  ) : (
                    <Button
                      variant={match || !version ? "primary" : "secondary"}
                      size="sm"
                      onClick={() => void download(e)}
                      disabled={downloading !== null}
                      leftIcon={downloading === e.filename ? <Spinner size={13} tone="inherit" /> : <Download size={13} />}
                    >
                      {downloading === e.filename
                        ? tr("cheats_downloading", undefined, "Downloading…")
                        : tr("cheats_download", undefined, "Download")}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {dialog}
    </div>
  );
}
