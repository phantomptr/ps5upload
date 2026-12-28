/**
 * Game Hub (v5 §6.2).
 *
 * Everything about one game behind one URL: `/games/:title_id`.
 *
 * Header: game icon, name, title_id, size, play time.
 * Tabs: Overview · Cheats · Saves · Add-ons · Updates
 *
 * Launching and closing live on the console rows (ConsolesCard), so with
 * several consoles it is always clear which one a game starts or stops on.
 * Each tab fetches its own data when opened.
 */
import { formatDate } from "../../lib/formatDate";
import { useGameLaunch } from "../../lib/useGameLaunch";
import { useStreamLaunch } from "../Play/game/streamLaunch";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useLocation,
  useParams,
  useNavigate,
  useSearchParams,
} from "react-router";
import {
  ArrowLeft,
  Gamepad2,
  Info,
  Save,
  Image as ImageIcon,
  Package,
  Download,
  Shield,
  CircleDot,
  Share2,
  MonitorPlay,
  Play,
} from "lucide-react";
import { SharePanel } from "../Share/SharePanel";

import {
  PageHeader,
  Button,
  Tabs,
  Badge,
  EmptyState,
  Card,
  Callout,
  Spinner,
  Toggle,
  SectionErrorBoundary,
} from "../../components";
import { GameIcon } from "../../components/GameIcon";
import { useTr } from "../../state/lang";
import {
  useLibraryStore,
  libraryForHost,
  refreshLibrary,
} from "../../state/library";
import { useLibraryScan } from "../../lib/useLibraryScan";
import { shownGamePath } from "./gamePath";
import { useConnectionStore } from "../../state/connection";
import { usePlayTimeStore } from "../../state/playTime";
import {
  appsInstalled,
  cheatsGet,
  cheatsToggle,
  pkgInstalledInventory,
  profileInfo,
  savesList,
  type InstalledTitle,
  type CheatMod,
  type ProfileUser,
  type SaveEntry,
} from "../../api/ps5";
import { transferAddr, hostOf, mgmtAddr } from "../../lib/addr";
import { useTitleInfo } from "../../lib/useTitleInfo";
import { rosterOnly, summaryLine } from "../../lib/gamePage";
import type { GameView } from "../../api/games";
import { useRosterStore } from "../../state/roster";
import { useGameView } from "./useGameView";
import { AddonIdRiskNotice, LaunchRiskNotice } from "./LaunchRiskNotice";
import { installedAddons } from "./installedAddons";
import { GamePackages } from "./GamePackages";
import { COVER_THUMB_PX, CollectionCover } from "../Collection/CollectionCover";
import { CoverFrame, PlatformTag } from "../../components/GameIconFrame";
import { ConsolesCard } from "./ConsolesCard";
import { DrivesCard } from "./DrivesCard";
import { GameDoctorCard } from "./GameDoctorCard";
import { OnThisPs5Card } from "./OnThisPs5Card";
import { RestoreHomeScreenCard, useRestoreCheck } from "./RestoreHomeScreen";
import { restoreNeeded } from "../../lib/titleRestore";
import { Ps5DrivesCard } from "./Ps5DrivesCard";
import { installedKindOf } from "./installedKind";
import { useSmpState } from "./SmpNeeded";
import { ConvertBuildsCard, NextStep } from "./NextStep";
import { TraceCard } from "./TraceCard";
import { TrophiesCard } from "./TrophiesCard";
import { playFor, useTrackedPlay } from "../../lib/trackedPlay";
import { shownSeconds, useKeptPlay } from "../../state/keptPlay";
import { PlayTimeEdit } from "./PlayTimeEdit";
import { PlayedLine } from "./PlayedLine";
import { CheatAppliedLine } from "../Cheats/CheatAppliedLine";
import { anyWaiting, codeCheatText } from "../Cheats/cheatApplied";
import { useWaitingPoll } from "../Cheats/waitingPoll";
import { runningOn, useRunningAppsStore } from "../../state/runningApps";
// Direct import to avoid the barrel's circular-dep warning at build.
import { SaveBackupsList } from "./SaveBackupsList";
import { GameBackupVersions } from "../Saves/OfflineBackups";
import { hasNoSaveHere } from "../Saves/missingBackups";
import { userHex, userName } from "../Saves/saveUsers";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { useOnChange } from "../../lib/useOnChange";

const TAB_IDS = ["overview", "cheats", "saves", "addons", "updates"] as const;

type TabId = (typeof TAB_IDS)[number];

export default function GameHubScreen() {
  const { title_id } = useParams<{ title_id: string }>();
  const tr = useTr();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const entries = useLibraryStore((s) => libraryForHost(s, host).entries);
  const mountMap = useLibraryStore((s) => libraryForHost(s, host).mountMap);
  const playTimeState = usePlayTimeStore();
  const [installedTitles, setInstalledTitles] = useState<InstalledTitle[]>([]);
  const gv = useGameView(title_id ?? "");
  const [sendHost, setSendHost] = useState<string | null>(null);
  // The copy a row's Send picked (a package is sent only when picked); null: the best one.
  const [sendPick, setSendPick] = useState<string | null>(null);
  const profiles = useRosterStore((s) => s.profiles);
  const names = useMemo(
    () =>
      Object.fromEntries(
        profiles.map((p) => [hostOf(p.host), p.name || hostOf(p.host)]),
      ),
    [profiles],
  );
  const connectedHost = payloadStatus === "up" ? hostOf(host ?? "") : "";
  const connectedEntry = gv.view?.consoles.find(
    (c) => c.host === connectedHost,
  );
  // #961: installed on a drive but missing from the home screen (Rebuild Database drops games
  // installed from fake packages): Play is replaced by Restore to home screen.
  const restore = useRestoreCheck(connectedHost, title_id);
  const notOnHomeScreen = restoreNeeded(restore.reply);
  // Back to wherever the page was opened from; Games when it was opened directly.
  const goBack = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate("/games");
  };

  // The connected console's installed titles: this game's "On this PS5" card, the name of a
  // game the drives scan doesn't have, and what a backport's library scan may walk.
  const [installedTick, setInstalledTick] = useState(0);
  // Cleared for another console only. The effect also runs again each time the page is shown
  // again: clearing then took "On this PS5" off the page until the list was read once more,
  // with whatever was open in it (and for good when that read failed).
  const titlesHost = useRef(host);
  useEffect(() => {
    if (titlesHost.current === host) return;
    titlesHost.current = host;
    setInstalledTitles([]);
  }, [host]);
  useEffect(() => {
    if (!host?.trim() || payloadStatus !== "up") return;
    let cancelled = false;
    appsInstalled(transferAddr(host.trim()))
      .then((res) => {
        if (!cancelled) setInstalledTitles(res.titles);
      })
      .catch(() => {
        // Non-fatal — library entries are the primary source.
      });
    return () => {
      cancelled = true;
    };
  }, [host, payloadStatus, installedTick]);
  // The PS5's drives: this game's folders and images, read here when the grid hasn't lately.
  useLibraryScan();
  const installedHere = useMemo(
    () =>
      title_id
        ? installedTitles.find(
            (t) => t.titleId.toUpperCase() === title_id.toUpperCase(),
          )
        : undefined,
    [installedTitles, title_id],
  );
  // A game from a disk image starts only while ShadowMount+ runs: Play waits for it.
  const disc = !!installedHere && installedKindOf(installedHere) === "disc";
  const smp = useSmpState(disc ? (host ?? "") : "");
  // The Collection's "Backport…" opens the panel on arrival.
  const location = useLocation();
  const handedBackport =
    (location.state as { backport?: boolean } | null)?.backport === true;
  // Share (the Collection's "Share…" opens it on arrival).
  const [sharing, setSharing] = useState(
    () => (location.state as { share?: boolean } | null)?.share === true,
  );

  // Determine the active tab from URL ?tab=
  const tabParam = searchParams.get("tab");
  const activeTab: TabId = TAB_IDS.find((t) => t === tabParam) ?? "overview";

  // Find the game in the library or installed apps
  const game = useMemo(() => {
    if (!title_id) return null;
    const app = installedTitles.find((a) => a.titleId === title_id);
    // Check library entries first (games on disk)
    const libEntry = entries?.find((e) => e.titleId === title_id);
    if (libEntry) {
      return {
        titleId: title_id,
        name: libEntry.name,
        // Where the console runs it from, when it is registered (#452).
        path: shownGamePath(libEntry.path, app, entries, mountMap),
        size: libEntry.size,
        source: "library" as const,
      };
    }
    // Check installed apps (fetched inline from the engine)
    if (app) {
      return {
        titleId: title_id,
        name: app.titleName ?? title_id,
        path: shownGamePath(undefined, app, entries, mountMap),
        size: 0,
        source: "installed" as const,
      };
    }
    // On another console, or only on the drives: the engine knows it.
    if (gv.view) {
      return {
        titleId: gv.view.title_id,
        name: gv.view.title,
        path: "",
        size: 0,
        source: "collection" as const,
      };
    }
    return null;
  }, [title_id, entries, mountMap, installedTitles, gv.view]);

  // The helper's tracked play time; the app's own count only when the helper has
  // no tracker to ask. The console's own count, through reinstalls, goes before both.
  const tracked = useTrackedPlay(host);
  const { seconds: playSeconds, lastSeenMs } = playFor(
    tracked,
    playTimeState,
    host,
    title_id,
  );
  const keptPlay = useKeptPlay(host);
  const [editingPlay, setEditingPlay] = useState(false);

  const tabs = useMemo(
    () =>
      TAB_IDS.map((id) => ({
        id,
        label: tabLabel(id, tr),
        icon: tabIcon(id),
      })),
    [tr],
  );

  // ── Play and Close game ───────────────────────────────────────────
  // One implementation for every place that offers them (lib/useGameLaunch): it closes a running
  // game first with the user's say-so, waits for the title to come up, and diagnoses (and for a
  // folder, repairs) a console that refuses homebrew.
  const launcher = useGameLaunch();
  // Running state comes from the shared store the shell's watcher keeps current.
  const running = useRunningAppsStore(
    (s) => !!title_id && runningOn(s, host).has(title_id),
  );
  const launching = !!title_id && launcher.launchingId === title_id;
  const stopping = !!title_id && launcher.stoppingId === title_id;
  const handleLaunch = () => {
    if (!title_id) return Promise.resolve();
    // Where the console runs it from (a folder or image), for the homebrew repair.
    const source = gv.view?.consoles.find(
      (c) => c.host === connectedHost,
    )?.registered_from;
    return launcher.launch({
      titleId: title_id,
      titleName: game?.name ?? title_id,
      source,
    });
  };
  const handleStop = () =>
    title_id
      ? launcher.stop({ titleId: title_id, titleName: game?.name ?? title_id })
      : Promise.resolve();
  // After an uninstall: what the console has, its row, and its drives, read again.
  const { refresh: refreshConsole } = gv;
  const onConsoleChanged = useCallback(() => {
    setInstalledTick((n) => n + 1);
    if (connectedHost) {
      void refreshConsole(connectedHost).catch(() => {});
      void refreshLibrary(connectedHost);
    }
  }, [connectedHost, refreshConsole]);

  // Play it on Remote Play: the stream starts (waking the console), then the game, on the Play
  // screen. Only for the connected console, once it is paired for Remote Play.
  const streamProfile = profiles.find((p) => hostOf(p.host) === hostOf(connectedHost));
  const canStream = !!(streamProfile?.wake_regist_key && streamProfile?.wake_rp_key);
  const handlePlayStream = () => {
    if (!title_id || !connectedHost) return;
    const source = gv.view?.consoles.find((c) => c.host === connectedHost)?.registered_from;
    useStreamLaunch.getState().request(connectedHost, {
      titleId: title_id,
      titleName: game?.name ?? title_id,
      source,
    });
    navigate("/play");
  };

  if (!title_id) {
    return (
      <div className="p-6">
        <EmptyState
          icon={Gamepad2}
          title={tr("game_hub_not_found", undefined, "Game not found")}
          message={tr(
            "game_hub_not_found_desc",
            undefined,
            "This title ID does not match any game on this computer, a saved server or a PS5.",
          )}
        />
      </div>
    );
  }

  if (!game && gv.loading) {
    return (
      <div className="app-page flex justify-center py-12">
        <Spinner size={20} />
      </div>
    );
  }

  if (!game) {
    const connected = payloadStatus === "up";
    return (
      <div className="p-6">
        <PageHeader
          icon={Gamepad2}
          title={title_id}
          description={tr("game_hub_not_found", undefined, "Game not found")}
          right={
            <Button
              variant="ghost"
              size="sm"
              leftIcon={<ArrowLeft size={16} className="rtl:rotate-180" />}
              onClick={goBack}
            >
              {tr("game_hub_back_games", undefined, "Back")}
            </Button>
          }
        />
        <EmptyState
          icon={Gamepad2}
          title={tr("game_hub_not_found", undefined, "Game not found")}
          message={
            connected
              ? tr(
                  "game_hub_not_found_desc",
                  undefined,
                  "This title ID does not match any game on this computer, a saved server or a PS5.",
                )
              : tr("v5_home_disconnected", undefined, "Not connected")
          }
        />
      </div>
    );
  }

  const playBlocked = notOnHomeScreen
                  ? tr(
                      "restore_play_blocked",
                      undefined,
                      "Not on the PS5's home screen: restore it first (below)",
                    )
                  : disc && smp.absent
                    ? tr(
                        "installed_play_needs_smp",
                        undefined,
                        "Needs ShadowMount+ running to mount and launch",
                      )
                    : undefined;
  // The page's one large button: Play streams it here, Launch on PS5 while Play isn't set up.
  const mainPlay =
    !connectedEntry?.installed || playBlocked || (running && !canStream) ? null : canStream ? "stream" : "launch";

  // Any cover the engine knows lights the page; the framed picture is the PS5's own icon for a game
  // that is only installed.
  const cover = gv.view?.cover;
  const knownCover = gv.view &&
    cover && {
      game_id: gv.view.title_id,
      title: game.name,
      local_cover: cover.startsWith("/api/collection/") ? "cover" : undefined,
      cover_stamp: /[?&]v=([^&]+)/.exec(cover)?.[1],
      cover_url: cover.startsWith("http") ? cover : undefined,
      locations: gv.view.copies,
    };
  const collectionCover = game.source === "collection" ? knownCover : null;

  return (
    <div className="app-page">
      {launcher.dialogs}
      {sharing && (
        <SharePanel
          target={{
            titleId: game.titleId,
            title: game.name,
            host: connectedHost || null,
            consolePath:
              connectedEntry?.installed && connectedEntry.registered_from
                ? connectedEntry.registered_from
                : game.source !== "collection" && game.path
                  ? game.path
                  : null,
            copies: gv.view?.copies ?? [],
          }}
          onClose={() => setSharing(false)}
        />
      )}
      {/* Hero: the framed cover beside a big title and the facts as chips, on a panel lit by the
          cover's own colours. */}
      <div className="mb-4">
        <button
          type="button"
          data-testid="game-back"
          onClick={goBack}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-sm font-medium text-[var(--color-muted)] transition-colors hover:bg-[var(--color-surface)] hover:text-[var(--color-text)]"
        >
          <ArrowLeft size={15} className="rtl:rotate-180" />
          {tr("game_hub_back_games", undefined, "Back")}
        </button>
      </div>
      <header className="surface-panel play-stage mb-6 p-5 sm:p-7">
        <div className="play-stage-light is-strong" aria-hidden data-testid="game-light">
          {knownCover ? (
            <CollectionCover game={knownCover} size={COVER_THUMB_PX} />
          ) : (
            <GameIcon host={host ?? ""} titleId={game.titleId} gamePath={game.path} alt="" size={120} rounded="" fill />
          )}
        </div>
        <div className="relative flex flex-col gap-5 sm:flex-row sm:items-center sm:gap-7">
          <CoverFrame
            className="w-36 shrink-0 sm:w-44"
            overlay={
              gv.view?.platform ? (
                <span className="absolute left-2 top-2">
                  <PlatformTag platform={gv.view.platform} />
                </span>
              ) : null
            }
          >
            {collectionCover ? (
              // The Collection's cover, with the same fallbacks as its cards (the IPC when the
              // window's own load is refused, then the initials): never a broken image.
              <CollectionCover className="h-full" game={collectionCover} />
            ) : (
              <GameIcon
                host={host ?? ""}
                titleId={game.titleId}
                gamePath={game.path}
                alt={game.name}
                size={120}
                rounded=""
                fill
              />
            )}
          </CoverFrame>

          <div className="min-w-0 flex-1">
            <h1 className="font-display text-[1.5rem] leading-[1.2] font-semibold tracking-[-0.02em] [overflow-wrap:anywhere] sm:text-[2.1rem]">
              {game.name}
            </h1>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <FactChip mono>{game.titleId}</FactChip>
              {game.size > 0 && <FactChip>{formatBytes(game.size)}</FactChip>}
              {running && (
                <FactChip
                  tone="good"
                  icon={
                    <CircleDot
                      size={12}
                      className="animate-pulse"
                      aria-hidden
                    />
                  }
                >
                  {tr("installed_badge_playing", undefined, "Playing")}
                </FactChip>
              )}
              {/* Captures are filed by date, not by game, so this opens all of them. */}
              <button
                type="button"
                onClick={() => navigate("/captures")}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 text-xs font-medium text-[var(--color-text)] shadow-[var(--edge-highlight)] transition-colors hover:bg-[var(--color-surface)]"
              >
                <ImageIcon size={12} aria-hidden />
                {tr("captures", undefined, "Screenshots & clips")}
              </button>
              <button
                type="button"
                onClick={() => setSharing(true)}
                data-testid="game-share"
                className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 text-xs font-medium text-[var(--color-text)] shadow-[var(--edge-highlight)] transition-colors hover:bg-[var(--color-surface)]"
              >
                <Share2 size={12} aria-hidden />
                {tr("share_button", undefined, "Share")}
              </button>
            </div>
            {/* What most people open this page for, first. Not when it can't start here now: the
                console's row below says why, and what to do. */}
            {mainPlay && (
              <div className="mt-5 flex flex-wrap items-center gap-3">
                <Button
                  size="lg"
                  variant="primary"
                  leftIcon={
                    launching ? <Spinner size={16} /> : mainPlay === "stream" ? <MonitorPlay size={17} /> : <Play size={16} />
                  }
                  disabled={launching}
                  onClick={mainPlay === "stream" ? handlePlayStream : () => void handleLaunch()}
                  data-testid={mainPlay === "stream" ? "game-play-stream" : "game-launch"}
                >
                  {launching
                    ? tr("game_hub_launching", undefined, "Starting…")
                    : mainPlay === "stream"
                      ? tr("game_play_here", undefined, "Play")
                      : tr("game_launch_on_ps5", undefined, "Launch on PS5")}
                </Button>
                {profiles.length > 1 && (
                  <span className="text-sm text-[var(--color-muted)]">{names[connectedHost] ?? connectedHost}</span>
                )}
              </div>
            )}
            <PlayedLine
              seconds={playSeconds}
              lastSeenMs={lastSeenMs}
              kept={keptPlay?.titles.get(game.titleId)}
              onEdit={keptPlay?.canSet && payloadStatus === "up" ? () => setEditingPlay(true) : undefined}
            />
            {editingPlay && keptPlay && (
              <PlayTimeEdit
                key={`${host}/${game.titleId}`}
                host={host}
                titleId={game.titleId}
                shownSecs={shownSeconds(keptPlay.titles.get(game.titleId), playSeconds) ?? 0}
                ps5Secs={keptPlay.titles.get(game.titleId)?.secs ?? 0}
                onClose={() => setEditingPlay(false)}
              />
            )}
            {gv.view &&
              (gv.view.consoles.length > 0 || gv.view.copies.length > 0) && (
                <p
                  className="mt-3 text-sm text-[var(--color-muted)]"
                  data-testid="game-summary"
                >
                  {summaryLine(
                    rosterOnly(gv.view, Object.keys(names)),
                    names,
                    tr,
                  )}
                </p>
              )}
            {game.path && (
              <p
                className="mt-2 truncate font-mono text-xs text-[var(--color-muted)]"
                title={game.path}
                data-testid="game-path"
              >
                {game.path}
              </p>
            )}
          </div>
        </div>
      </header>

      {/* Tabs */}
      <Tabs
        tabs={tabs}
        value={activeTab}
        onChange={(id) => setSearchParams({ tab: id })}
        variant="underline"
        ariaLabel={tr("game_hub_overview", undefined, "Game tabs")}
        className="mb-6"
      />

      {activeTab === "overview" && (
        // One column on a phone; on a wide window the console side (its rows, what the
        // connected PS5 has, its drives) beside this computer's side (copies, builds, traces).
        <div className="mb-4 grid gap-4 xl:grid-cols-2 xl:items-start">
          <div className="xl:col-span-2 empty:hidden">
            <LaunchRiskNotice copies={gv.view?.copies ?? []} />
            <AddonIdRiskNotice copies={gv.view?.copies ?? []} />
          </div>
          <div className="xl:col-span-2 empty:hidden">
            <NextStep
              view={gv.view}
              connectedHost={connectedHost}
              consoleName={names[connectedHost] ?? connectedHost}
              consoles={profiles.length}
              onSend={() => {
                setSendPick(null);
                setSendHost(connectedHost || null);
              }}
            />
          </div>
          <div className="grid min-w-0 gap-4">
            <ConsolesCard
              titleId={game.titleId}
              consoles={profiles.map((p) => ({
                host: hostOf(p.host),
                name: p.name || hostOf(p.host),
              }))}
              connected={connectedHost}
              view={gv.view}
              refresh={gv.refresh}
              onPlay={() => void handleLaunch()}
              onPlayStream={canStream ? handlePlayStream : undefined}
              playAbove={mainPlay}
              launching={launching}
              running={running}
              onStop={() => void handleStop()}
              stopping={stopping}
              sendHost={sendHost}
              sendPick={sendPick}
              setSendHost={(h) => {
                setSendPick(null);
                setSendHost(h);
              }}
              playBlocked={playBlocked}
            />
            {connectedHost && title_id && (
              <SectionErrorBoundary logName="restore card" resetKey={`${connectedHost}/${title_id}`}>
                <RestoreHomeScreenCard
                  host={connectedHost}
                  titleId={title_id.toUpperCase()}
                  name={game?.name ?? title_id}
                  reply={restore.reply}
                  onChanged={() => {
                    restore.refresh();
                    onConsoleChanged();
                  }}
                />
              </SectionErrorBoundary>
            )}
            {connectedHost && installedHere && (
              <OnThisPs5Card
                host={connectedHost}
                consoleName={names[connectedHost] ?? connectedHost}
                title={installedHere}
                allTitles={installedTitles}
                running={running}
                openBackport={handedBackport}
                onLaunch={() => void handleLaunch()}
                onChanged={onConsoleChanged}
              />
            )}
            {connectedHost && title_id && (installedHere || notOnHomeScreen || connectedEntry?.installed) && (
              <SectionErrorBoundary logName="doctor card" resetKey={`${connectedHost}/${title_id}`}>
                <GameDoctorCard
                  key={`${connectedHost}/${title_id}`}
                  host={connectedHost}
                  titleId={title_id.toUpperCase()}
                  name={game?.name ?? title_id}
                />
              </SectionErrorBoundary>
            )}
            {connectedHost && title_id && /^PPSA\d{5}$/i.test(title_id) && (installedHere || connectedEntry?.installed) && (
              <SectionErrorBoundary logName="trophies card" resetKey={`${connectedHost}/${title_id}`}>
                <TrophiesCard key={`${connectedHost}/${title_id}`} host={connectedHost} titleId={title_id.toUpperCase()} />
              </SectionErrorBoundary>
            )}
            {connectedHost && (
              <Ps5DrivesCard host={connectedHost} titleId={game.titleId} onChanged={onConsoleChanged} />
            )}
          </div>
          <div className="grid min-w-0 gap-4">
            <DrivesCard
              view={gv.view}
              connectedHost={connectedHost}
              onSend={(path) => {
                setSendPick(path);
                setSendHost(connectedHost || null);
              }}
              onChanged={() => void gv.reload()}
            />
            <ConvertBuildsCard view={gv.view} connectedHost={connectedHost} />
            {/* Measuring needs the game as a folder on the connected console (an image is
                read-only, and the journal is written into the game's folder). */}
            {(() => {
              const folder =
                connectedEntry?.installed && connectedEntry.registered_from
                  ? connectedEntry.registered_from
                  : game.source === "installed" && game.path
                    ? game.path
                    : null;
              const isFolder =
                !!folder &&
                /^\//.test(folder) &&
                !/\.(exfat|ffpkg|ffpfs|ffpfsc)$/i.test(folder);
              return (
                <TraceCard
                  titleId={game.titleId}
                  host={connectedHost && isFolder ? connectedHost : null}
                  gamePath={isFolder ? folder : null}
                  consoleName={names[connectedHost] ?? connectedHost}
                  running={running}
                />
              );
            })()}
          </div>
        </div>
      )}

      {/* The other tabs are about the connected console: say which, and when it lacks the game. */}
      {activeTab !== "overview" &&
        activeTab !== "updates" &&
        activeTab !== "addons" &&
        connectedHost && (
          <div
            className="mb-3 text-xs text-[var(--color-muted)]"
            data-testid="game-tab-console"
          >
            {connectedEntry && !connectedEntry.installed
              ? tr(
                  "game_tab_not_on",
                  { name: names[connectedHost] ?? connectedHost },
                  "Not on {name}",
                )
              : tr(
                  "game_tab_on",
                  { name: names[connectedHost] ?? connectedHost },
                  "On {name}",
                )}
          </div>
        )}

      {/* Tab content */}
      <GameTabContent
        view={gv.view}
        game={game}
        host={host}
        tab={activeTab}
        refreshView={() => {
          if (host?.trim()) void gv.refresh(host).catch(() => {});
        }}
      />
    </div>
  );
}

/** A fact about the game as a quiet pill (title id, size, play time). */
function FactChip({
  children,
  icon,
  mono = false,
  tone,
}: {
  children: React.ReactNode;
  icon?: React.ReactNode;
  mono?: boolean;
  tone?: "good";
}) {
  return (
    <span
      className={`inline-flex min-h-8 items-center gap-1.5 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 text-xs font-medium shadow-[var(--edge-highlight)] ${
        mono ? "font-mono" : ""
      } ${tone === "good" ? "text-[var(--color-good)]" : "text-[var(--color-text)]"}`}
    >
      {icon}
      {children}
    </span>
  );
}

/** Render the content for the active tab. */
function GameTabContent({
  tab,
  view,
  game,
  host,
  refreshView,
}: {
  tab: TabId;
  view: GameView | null;
  game: GameInfo;
  host: string | null;
  /** Read this game on the console again (its installed version, after an update install). */
  refreshView: () => void;
}) {
  switch (tab) {
    case "overview":
      // The consoles and drives cards above are the overview; the hero has the facts.
      return null;
    case "cheats":
      return <CheatsTab titleId={game.titleId} host={host} />;
    case "saves":
      return <SavesTab titleId={game.titleId} host={host} />;
    case "addons":
      return (
        <PackagesTab
          titleId={game.titleId}
          title={game.name}
          host={host}
          view={view}
          kind="addons"
          refreshView={refreshView}
        />
      );
    case "updates":
      return (
        <PackagesTab
          titleId={game.titleId}
          title={game.name}
          host={host}
          view={view}
          kind="updates"
          refreshView={refreshView}
        />
      );
    default:
      return null;
  }
}

/**
 * Shared fetch-on-mount shell for the tabs that pull from the console.
 *
 * Every remote tab needs the same three-state render (loading / error /
 * data) plus the same "not connected" short-circuit, so it lives here
 * once instead of five times. `deps` re-runs the fetch the same way
 * `useEffect` deps do.
 */
function useTabFetch<T>(
  host: string | null,
  fetcher: (addr: string) => Promise<T>,
  deps: unknown[],
): {
  data: T | null;
  loading: boolean;
  /** The data on hand answers this same question (console and deps), so a read under way is
   *  only a refresh: the tab keeps showing it. The effect runs again each time the page is
   *  shown again, and swapping the body for "Loading…" then threw away what was open in it. */
  refreshing: boolean;
  error: string | null;
  setData: (data: T) => void;
  /** Ask again (the answer changed: an install finished). The data on hand stays shown. */
  reload: () => void;
  /** When the data on hand was asked for (ms), or set by `setData`: what changed on the
   *  console after it is not in it. 0 while there is none. */
  askedAt: number;
} {
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const [asks, setAsks] = useState(0);
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dataFor, setDataFor] = useState<string | null>(null);
  const [askedAt, setAskedAt] = useState(0);
  const asked = JSON.stringify([host, ...deps]);

  useEffect(() => {
    if (!host?.trim() || payloadStatus !== "up") {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    const startedAt = Date.now();
    setLoading(true);
    setError(null);
    fetcher(transferAddr(host.trim()))
      .then((res) => {
        if (cancelled) return;
        setData(res);
        setDataFor(asked);
        setAskedAt(startedAt);
      })
      .catch((e) => {
        if (!cancelled) setError(humanizeCaught(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // `fetcher` is intentionally excluded — callers pass an inline closure,
    // so including it would refetch on every render. `deps` is the contract.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, payloadStatus, asks, ...deps]);

  const reload = useCallback(() => setAsks((n) => n + 1), []);
  const setDataNow = useCallback((d: T) => {
    setData(d);
    setAskedAt(Date.now());
  }, []);
  return {
    data,
    loading,
    refreshing: loading && data !== null && dataFor === asked,
    error,
    setData: setDataNow,
    reload,
    askedAt,
  };
}

/** Standard card wrapper for a fetched tab: title, spinner, error, body. */
function TabCard({
  icon: Icon,
  title,
  loading,
  refreshing,
  error,
  children,
}: {
  icon: typeof Info;
  title: string;
  loading?: boolean;
  /** Loading over data already shown: the spinner turns, the body stays. */
  refreshing?: boolean;
  error?: string | null;
  children: React.ReactNode;
}) {
  const tr = useTr();
  return (
    <Card>
      <h2 className="mb-4 flex items-center gap-3 text-[1.0625rem] font-semibold tracking-[-0.01em]">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--color-accent-soft)] text-[var(--color-accent-bright)]">
          <Icon size={15} aria-hidden />
        </span>
        {title}
        {loading && <Spinner size={14} />}
      </h2>
      {error ? (
        <Callout
          tone="error"
          title={tr("game_hub_error_title", undefined, "Error")}
        >
          {error}
        </Callout>
      ) : loading && !refreshing ? (
        <p className="text-sm text-[var(--color-muted)]">
          {tr("loading", undefined, "Loading…")}
        </p>
      ) : (
        children
      )}
    </Card>
  );
}

/** Shown by remote tabs when there's no live console to query. */
function NotConnectedNote() {
  const tr = useTr();
  return (
    <p className="text-sm text-[var(--color-muted)]">
      {tr(
        "game_hub_needs_connection",
        undefined,
        "Connect to a PS5 to load this.",
      )}
    </p>
  );
}

/** Cheats tab — the cheat mods this title has, each individually toggleable. */
function CheatsTab({
  titleId,
  host,
}: {
  titleId: string;
  host: string | null;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const connected = !!host?.trim() && payloadStatus === "up";
  const { data, loading, refreshing, error, setData } = useTabFetch(
    host,
    (addr) => cheatsGet(titleId, addr),
    [titleId],
  );

  // Local echo of each toggle so the switch responds immediately; the
  // console is the source of truth on the next load.
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  // Not when the page is only shown again: the switch then jumped back until the next load.
  useOnChange(titleId, () => setOverrides({}));
  useOnChange(data, () => setOverrides({}));
  const [busyIndex, setBusyIndex] = useState<number | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const onToggle = async (mod: CheatMod, next: boolean) => {
    if (!host?.trim()) return;
    setBusyIndex(mod.index);
    setToggleError(null);
    setOverrides((o) => ({ ...o, [mod.index]: next }));
    try {
      const res = await cheatsToggle(
        titleId,
        mod.index,
        next,
        transferAddr(host.trim()),
      );
      if (!res.ok) throw new Error(res.err || "Toggle rejected by the console");
    } catch (e) {
      // Roll the switch back — the console didn't accept it — then read what the console
      // has: an off that went through but could not be saved is still off in the game.
      setOverrides((o) => ({ ...o, [mod.index]: !next }));
      setToggleError(codeCheatText(e instanceof Error ? e.message : null, tr) ?? humanizeCaught(e));
      void cheatsGet(titleId, transferAddr(host.trim()))
        .then(setData)
        .catch(() => {});
    } finally {
      setBusyIndex(null);
    }
  };

  const mods = data?.mods ?? [];
  // A cheat waiting for the game to load (#627): read the list again quietly until it applies,
  // as the Cheats screen does. Statuses come only for the game running now.
  const pollHost = connected && host ? transferAddr(host.trim()) : "";
  useWaitingPoll(
    !!pollHost && anyWaiting(mods),
    `${titleId}@${pollHost}`,
    () => cheatsGet(titleId, pollHost),
    setData,
    () => busyIndex !== null,
  );
  return (
    <TabCard
      icon={Shield}
      title={tr("game_hub_cheats", undefined, "Cheats")}
      loading={loading}
      refreshing={refreshing}
      error={error ?? data?.error ?? null}
    >
      {!connected ? (
        <NotConnectedNote />
      ) : mods.length === 0 ? (
        // Nothing on the console yet: say so and take them to where cheats are downloaded,
        // with this game already selected there.
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "game_hub_no_cheats_v2",
              undefined,
              "No cheats for this game on the PS5 yet. Download them in Cheats, then turn them on here.",
            )}
          </p>
          <Button
            size="sm"
            variant="primary"
            leftIcon={<Shield size={13} />}
            onClick={() => navigate("/cheats", { state: { titleId } })}
          >
            {tr("game_hub_get_cheats", undefined, "Find cheats for this game")}
          </Button>
        </div>
      ) : (
        <>
          {toggleError && (
            <Callout
              tone="error"
              title={tr(
                "game_hub_cheat_toggle_failed",
                undefined,
                "Couldn’t change that cheat",
              )}
              className="mb-3"
              onDismiss={() => setToggleError(null)}
            >
              {toggleError}
            </Callout>
          )}
          <ul className="divide-y divide-[var(--color-border)]">
            {mods.map((mod) => (
              <li key={mod.index} className="py-2">
                <Toggle
                  checked={overrides[mod.index] ?? mod.on}
                  disabled={busyIndex === mod.index}
                  onChange={(next) => onToggle(mod, next)}
                  label={mod.name}
                  hint={mod.desc || undefined}
                />
                {/* What happened in the running game (#627); a switch flipped here waits for the next read. */}
                {overrides[mod.index] === undefined && <CheatAppliedLine mod={mod} className="mt-0.5" />}
              </li>
            ))}
          </ul>
        </>
      )}
    </TabCard>
  );
}

/** Saves tab — this title's save folders across every user account. */
function SavesTab({ titleId, host }: { titleId: string; host: string | null }) {
  const tr = useTr();
  const navigate = useNavigate();
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const connected = !!host?.trim() && payloadStatus === "up";
  // user_id=0 lists every user's saves; we filter to this title client-side.
  const { data, loading, refreshing, error, reload } = useTabFetch(
    host,
    (addr) => savesList(addr, 0),
    [],
  );

  const saves = useMemo(
    () => (data?.saves ?? []).filter((s: SaveEntry) => s.title_id === titleId),
    [data, titleId],
  );
  // The console's users, for their names and Restore to another user (#612); null while asked.
  const [users, setUsers] = useState<ProfileUser[] | null>(null);
  useEffect(() => {
    // Another console's users must not be offered here.
    setUsers(null);
    if (!connected || !host) return;
    let live = true;
    profileInfo(mgmtAddr(host))
      .then((p) => live && setUsers(p.users ?? []))
      .catch(() => live && setUsers([]));
    return () => {
      live = false;
    };
  }, [connected, host]);
  const gameName = useTitleInfo(titleId)?.title ?? null;

  return (
    <TabCard
      icon={Save}
      title={tr("game_hub_saves", undefined, "Saves")}
      loading={loading}
      refreshing={refreshing}
      error={error}
    >
      {!connected ? (
        <GameBackupVersions
          key={titleId}
          titleId={titleId}
          game={gameName ?? titleId}
          showUser
          heading={tr(
            "game_hub_saves_offline",
            undefined,
            "Backups of this game's saves. Connect the PS5 to restore one.",
          )}
          empty={<NotConnectedNote />}
        />
      ) : (
        data && (
          <>
            {saves.length > 0 && (
              <ul className="divide-y divide-[var(--color-border)]">
                {saves.map((s) => (
                  <li key={s.path} className="py-2">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-muted)]" title={s.path}>
                      <Badge tone="neutral" variant="soft">
                        {s.kind === "ps4" ? "PS4" : "PS5"}
                      </Badge>
                      <span className="text-sm font-medium text-[var(--color-text)]">
                        {userName(s.user_id, users ?? []) ??
                          tr("saves_user_other", { id: userHex(s.user_id) }, "Other user ({id})")}
                      </span>
                      {s.size > 0 && <span>· {formatBytes(s.size)}</span>}
                      {s.mtime > 0 && (
                        <span>· {formatDate(new Date(s.mtime * 1000))}</span>
                      )}
                    </div>
                    {host && (
                      <SaveBackupsList
                        host={host}
                        save={s}
                        users={users ?? []}
                        saves={data.saves}
                        game={gameName ?? undefined}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
            {/* Backups with no save here to restore them from: a reset PS5, a deleted save, another
                user's. Once the users are known: whose they are decides which those are. */}
            {host && users !== null && (
              <GameBackupVersions
                key={titleId}
                titleId={titleId}
                game={gameName ?? titleId}
                mine={(b) => hasNoSaveHere(b, data.saves, users)}
                into={{ host, users, saves: data.saves, onDone: reload }}
                showUser
                heading={
                  saves.length > 0
                    ? tr("game_hub_saves_missing_more", undefined, "Other backups of this game:")
                    : tr(
                        "game_hub_saves_missing",
                        undefined,
                        "This PS5 has no save of this game, but there are backups:",
                      )
                }
                empty={
                  saves.length === 0 && (
                    <p className="text-sm text-[var(--color-muted)]">
                      {tr("game_hub_no_saves", undefined, "No save data found for this title.")}
                    </p>
                  )
                }
              />
            )}
          </>
        )
      )}
      <div className="mt-4">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => navigate("/saves", { state: { titleId } })}
        >
          {tr(
            "game_hub_manage_saves",
            undefined,
            "Back up / restore in Saves",
          )}
        </Button>
      </div>
    </TabCard>
  );
}

/**
 * Add-ons / Updates tab — staged packages for this title, split by PARAM.SFO
 * CATEGORY. `ac` is DLC, `gp` is an update/patch. Both come from the same
 * per-host package library store, so one component serves both tabs.
 */
function PackagesTab({
  titleId,
  title,
  host,
  view,
  kind,
  refreshView,
}: {
  titleId: string;
  title: string;
  host: string | null;
  view: GameView | null;
  kind: "addons" | "updates";
  refreshView: () => void;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const connected = !!host?.trim() && payloadStatus === "up";
  const isAddons = kind === "addons";
  // What the console has installed for this title now: only the Add-ons tab asks.
  const inventory = useTabFetch(
    isAddons ? host : null,
    (addr) => pkgInstalledInventory(addr, titleId),
    [titleId],
  );
  const installed = useMemo(
    () => installedAddons(inventory.data ?? [], view?.copies ?? []),
    [inventory.data, view?.copies],
  );
  return (
    <TabCard
      icon={isAddons ? Package : Download}
      title={
        isAddons
          ? tr("game_hub_addons", undefined, "Add-ons")
          : tr("game_hub_updates", undefined, "Updates")
      }
    >
      {!connected ? (
        <NotConnectedNote />
      ) : isAddons ? (
        <section data-testid="game-installed-addons">
          <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold text-[var(--color-muted)]">
            {tr("game_hub_addons_installed", undefined, "Installed on this PS5")}
            {inventory.loading && <Spinner size={12} />}
          </h3>
          {inventory.error ? (
            <p className="text-sm text-[var(--color-muted)]">
              {tr(
                "game_hub_addons_installed_failed",
                { error: inventory.error },
                "Couldn't read the add-ons on this PS5: {error}",
              )}
            </p>
          ) : inventory.data === null ? (
            inventory.loading ? (
              <p className="text-sm text-[var(--color-muted)]">
                {tr("loading", undefined, "Loading…")}
              </p>
            ) : null
          ) : installed.length === 0 ? (
            <p className="text-sm text-[var(--color-muted)]">
              {tr(
                "game_hub_addons_none_installed",
                undefined,
                "No add-ons installed on this PS5.",
              )}
            </p>
          ) : null}
          <GamePackages
            key={`${host ?? ""}\u0000${titleId}`}
            titleId={titleId}
            title={title}
            host={host ?? ""}
            view={view}
            kind="addons"
            installed={installed}
            inventoryReady={inventory.data !== null || !!inventory.error}
            readSince={inventory.askedAt}
            onUninstalled={(a) =>
              inventory.setData(
                (inventory.data ?? []).filter(
                  (x) => !x.path.startsWith(`${a.drive}/user/addcont/${titleId}/${a.label}/`),
                ),
              )
            }
            onInstallsDone={() => {
              inventory.reload();
              refreshView();
            }}
          />
        </section>
      ) : (
        <GamePackages
          key={`${host ?? ""}\u0000${titleId}`}
          titleId={titleId}
          title={title}
          host={host ?? ""}
          view={view}
          kind="updates"
          installed={[]}
          inventoryReady
          onInstallsDone={refreshView}
        />
      )}
      <div className="mt-4">
        <Button variant="ghost" size="sm" onClick={() => navigate("/send")}>
          {tr("game_hub_open_install_v2", undefined, "Open Upload & Install")}
        </Button>
      </div>
    </TabCard>
  );
}

interface GameInfo {
  titleId: string;
  name: string;
  path: string;
  size: number;
  source: "library" | "installed" | "collection";
}

/** Overview tab — game info, description, play time, last played. */
/** Tab label lookup. */
function tabLabel(
  id: TabId,
  tr: (
    key: string,
    vars?: Record<string, string | number>,
    fallback?: string,
  ) => string,
): string {
  switch (id) {
    case "overview":
      return tr("game_hub_overview", undefined, "Overview");
    case "cheats":
      return tr("game_hub_cheats", undefined, "Cheats");
    case "saves":
      return tr("game_hub_saves", undefined, "Saves");
    case "addons":
      return tr("game_hub_addons", undefined, "Add-ons");
    case "updates":
      return tr("game_hub_updates", undefined, "Updates");
    default:
      return id;
  }
}

/** Tab icon lookup. */
function tabIcon(id: TabId) {
  switch (id) {
    case "overview":
      return Info;
    case "cheats":
      return Shield;
    case "saves":
      return Save;
    case "addons":
      return Package;
    case "updates":
      return Download;
    default:
      return Info;
  }
}
