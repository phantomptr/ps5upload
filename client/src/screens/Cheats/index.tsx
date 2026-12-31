import { LocalCheatImport } from "./LocalCheatImport";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import { cachedCheatIndex, loadCheatIndex } from "../../lib/cheatIndex";
import { Gamepad2, Globe, Power, RefreshCw, RotateCcw, WandSparkles, Zap } from "lucide-react";
import {
  PageHeader,
  Button,
  ErrorCard,
  ConnectionGate,
  EmptyState,
  GameIcon,
  Spinner,
} from "../../components";
import { useTr } from "../../state/lang";
import { useConnectionStore } from "../../state/connection";
import { hostOf, transferAddr } from "../../lib/addr";
import { humanizePs5Error } from "../../lib/humanizeError";
import {
  appInfoDetails,
  appsInstalled,
  cheatsCodeSet,
  cheatsEngineSet,
  cheatsList,
  cheatsReload,
  cheatsStatus,
  type AppInfoDetails,
  type CheatRepoEntry,
  type CheatTitle,
  type CheatsStatusResponse,
  type InstalledTitle,
} from "../../api/ps5";
import { RepoBrowser } from "./RepoBrowser";
import { CheatGameList } from "./CheatGameList";
import { CheatGameDetail } from "./CheatGameDetail";
import { CodeCheatsSwitch } from "./CodeCheatsSwitch";
import { namesFromRepoEntries } from "../../lib/cheatBrowse";
import {
  applyCheatFilters,
  buildCheatGames,
  cheatSections,
  EMPTY_CHEAT_FILTERS,
  type CheatListFilters,
} from "../../lib/cheatGames";
import { useToast } from "../../state/toasts";
import { reapplyToast } from "./reapplyToast";
import { usePoll } from "../../lib/usePoll";
import { cacheDetails, cachedDetails } from "../../lib/cheatDetailsCache";

export default function CheatsScreen() {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const addr = host ? transferAddr(host) : "";
  const up = !!addr && payloadStatus === "up";

  const [installed, setInstalled] = useState<InstalledTitle[]>([]);
  const [downloaded, setDownloaded] = useState<CheatTitle[]>([]);
  const [status, setStatus] = useState<CheatsStatusResponse | null>(null);
  const [index, setIndex] = useState<CheatRepoEntry[]>(cachedCheatIndex() ?? []);
  const [indexError, setIndexError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeBusy, setCodeBusy] = useState(false);
  // A game handed over by its page ("Find cheats for this game") opens selected.
  const handedState = useLocation().state as { titleId?: string } | null;
  const handedTitleId = handedState?.titleId?.toUpperCase() ?? null;
  const [selectedId, setSelectedId] = useState<string | null>(handedTitleId);
  const [filters, setFilters] = useState<CheatListFilters>(EMPTY_CHEAT_FILTERS);
  const { toast } = useToast();
  const [showBrowser, setShowBrowser] = useState(false);
  const [details, setDetails] = useState<Map<string, AppInfoDetails | null>>(new Map());

  // The console the screen is on now, and the newest list read: a reply that comes back after a
  // switch to another PS5 (or after a newer read) is dropped, not shown as this one's.
  const addrNow = useRef(addr);
  const refreshSeq = useRef(0);
  useEffect(() => {
    if (addrNow.current === addr) return;
    addrNow.current = addr;
    refreshSeq.current++;
    setInstalled([]);
    setDownloaded([]);
    setStatus(null);
    setDetails(new Map());
    setError(null);
    setLoading(false);
  }, [addr]);

  const refresh = useCallback(async () => {
    if (!up) return;
    const seq = ++refreshSeq.current;
    const current = () => seq === refreshSeq.current && addrNow.current === addr;
    setLoading(true);
    setError(null);
    try {
      const [list, st, apps] = await Promise.all([
        cheatsList(addr),
        cheatsStatus(addr).catch(() => null),
        appsInstalled(addr).catch(() => null),
      ]);
      if (!current()) return;
      setDownloaded(list.titles ?? []);
      setStatus(st);
      if (apps) setInstalled(apps.titles);
    } catch (e) {
      if (current()) setError(humanizePs5Error(String(e)));
    } finally {
      if (current()) setLoading(false);
    }
  }, [addr, up]);

  // A game starting or closing unlocks or locks the switches: followed while this is on screen.
  // usePoll holds off during transfers and while the window is hidden.
  usePoll(
    () =>
      cheatsStatus(addr)
        .then((st) => {
          if (addrNow.current === addr) setStatus(st);
        })
        .catch(() => {}),
    5000,
    { host: host ?? undefined, enabled: up, immediate: false },
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // Having all of the index up front is what lets the list say which games have cheats
    // before anyone searches.
    if (cachedCheatIndex()) return;
    void (async () => {
      try {
        setIndex(await loadCheatIndex());
      } catch {
        // Offline or a repo is down: the list still shows your games and
        // the cheats already on the console, just not what else exists.
        setIndexError(true);
      }
    })();
  }, []);

  const repoNames = useMemo(() => namesFromRepoEntries(index), [index]);
  // The id, not the status object: the 5 s poll stores a new object each time, and the list (a
  // join over the whole cheat index) and the version reads below were redone on every poll.
  const runningTitleId = status?.game_running ? (status.game_title_id ?? null) : null;
  const games = useMemo(
    () =>
      buildCheatGames({
        installed,
        downloaded,
        index,
        runningTitleId,
        repoNames,
      }),
    [installed, downloaded, index, runningTitleId, repoNames],
  );
  const sections = useMemo(() => cheatSections(applyCheatFilters(games, filters)), [games, filters]);
  const selected = games.find((g) => g.titleId === selectedId) ?? null;

  // Versions for the games that have cheats, fetched one at a time in the
  // background: the list can then say "for your version", which is the
  // difference between a cheat that works and one that does nothing.
  useEffect(() => {
    if (!up) return;
    const h = hostOf(host);
    const wanted = games.filter(
      (g) => g.installed && (g.available.length > 0 || g.downloaded || g.titleId === selectedId),
    );
    let cancelled = false;
    void (async () => {
      // The selected game first: its detail pane is waiting on it.
      const ordered = [...wanted].sort(
        (a, b) => Number(b.titleId === selectedId) - Number(a.titleId === selectedId),
      );
      for (const g of ordered) {
        if (cancelled) return;
        const key = `${h}/${g.titleId}`;
        let read = cachedDetails(key, Date.now());
        if (!read) {
          read = await appInfoDetails(addr, g.titleId);
          cacheDetails(key, read, Date.now());
        }
        if (cancelled) return;
        const fresh = read;
        setDetails((prev) => {
          if (prev.get(g.titleId) === fresh) return prev;
          const next = new Map(prev);
          next.set(g.titleId, fresh);
          return next;
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [games, up, addr, host, selectedId]);

  // Open the game being played, or failing that the first game with cheats
  // ready — on a wide screen an empty right-hand pane is wasted.
  useEffect(() => {
    if (selectedId || typeof window === "undefined") return;
    if (!window.matchMedia?.("(min-width: 768px)").matches) return;
    const first = sections.find((s) => s.key !== "none")?.games[0];
    if (first) setSelectedId(first.titleId);
  }, [sections, selectedId]);

  async function setEngine(enabled: boolean) {
    try {
      const r = await cheatsEngineSet(enabled, addr);
      setStatus((prev) => (prev ? { ...prev, enabled: r.enabled } : prev));
    } catch (e) {
      setError(humanizePs5Error(String(e)));
    }
  }

  async function setCode(allow: boolean) {
    setCodeBusy(true);
    try {
      await cheatsCodeSet(allow, addr);
      if (addrNow.current === addr) setStatus((prev) => (prev ? { ...prev, code_cheats: allow } : prev));
    } catch (e) {
      if (addrNow.current === addr) setError(humanizePs5Error(String(e)));
    } finally {
      setCodeBusy(false);
    }
  }

  // Re-reads the cheat files on the console and applies them again to the
  // running game (the console says so on the TV), so it is its own button, not
  // what Refresh does. The toast follows what the console reports afterwards.
  async function reapply() {
    try {
      await cheatsReload(addr);
      const st = await cheatsStatus(addr).catch(() => null);
      toast(reapplyToast(st, tr));
    } catch (e) {
      setError(humanizePs5Error(String(e)));
    }
    await refresh();
  }

  const nothingDownloaded = downloaded.length === 0;

  return (
    <div className="app-page space-y-4">
      <PageHeader
        icon={WandSparkles}
        title={tr("cheats_title", undefined, "Cheats")}
        description={tr(
          "cheats_description_v2",
          undefined,
          "Pick a game, download cheats made for its version, then switch them on while you play.",
        )}
        right={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {up && <LocalCheatImport key={host} host={host} onImported={() => void refresh()} />}
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Globe size={14} />}
              onClick={() => setShowBrowser(true)}
              disabled={!up}
              title={tr(
                "cheats_browse_all_hint",
                undefined,
                "Search the whole collection, including games that aren't on this PS5",
              )}
            >
              {tr("cheats_browse_all", undefined, "Browse all cheats")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void refresh()}
              disabled={loading || !up}
              aria-label={tr("cheats_refresh", undefined, "Refresh")}
              title={tr("cheats_refresh", undefined, "Refresh")}
            >
              {loading ? <Spinner size={14} tone="inherit" /> : <RefreshCw size={14} />}
            </Button>
          </div>
        }
      />

      <ConnectionGate>
        {error && <ErrorCard title={error} onRetry={() => void refresh()} />}

        {status && (
          <EngineBar
            host={host}
            status={status}
            runningName={games.find((g) => g.running)?.name ?? null}
            onToggle={() => void setEngine(!status.enabled)}
            onReapply={() => void reapply()}
            onOpenRunning={() => status.game_title_id && setSelectedId(status.game_title_id.toUpperCase())}
          />
        )}

        {status && <CodeCheatsSwitch status={status} busy={codeBusy} onChange={(on) => void setCode(on)} />}

        {nothingDownloaded && (
          <ol className="grid gap-2 text-xs sm:grid-cols-3">
            {[
              tr("cheats_step1", undefined, "Pick one of your games below."),
              tr("cheats_step2", undefined, "Download a cheat made for your game's version."),
              tr("cheats_step3_v2", undefined, "Start the game on the PS5, then switch cheats on here."),
            ].map((text, i) => (
              <li
                key={i}
                className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2"
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--color-accent-solid)] text-[11px] font-semibold text-[var(--color-accent-contrast)]">
                  {i + 1}
                </span>
                <span className="text-[var(--color-muted)]">{text}</span>
              </li>
            ))}
          </ol>
        )}

        {indexError && (
          <p className="text-xs text-[var(--color-warn)]">
            {tr(
              "cheats_index_offline",
              undefined,
              "Couldn't reach the cheat collection, so only cheats already on the PS5 are shown.",
            )}
          </p>
        )}

        {games.length === 0 && !loading ? (
          <EmptyState
            icon={Gamepad2}
            title={tr("cheats_no_games", undefined, "No games found on this PS5.")}
            message={tr(
              "cheats_no_games_hint",
              undefined,
              "Install a game first, or use Browse all cheats to get cheats for any game.",
            )}
          />
        ) : (
          <div className="grid gap-5 md:grid-cols-[minmax(260px,340px)_1fr]">
            <div className={selected ? "max-md:hidden" : ""}>
              <CheatGameList
                host={host}
                sections={sections}
                filters={filters}
                onFilters={setFilters}
                selectedId={selectedId}
                onSelect={setSelectedId}
                details={details}
              />
            </div>
            <div className={selected ? "" : "max-md:hidden"}>
              {selected ? (
                <CheatGameDetail
                  key={selected.titleId}
                  host={host}
                  addr={addr}
                  game={selected}
                  details={details.get(selected.titleId)}
                  codeAllowed={status?.code_cheats}
                  onChanged={refresh}
                  onBack={() => setSelectedId(null)}
                />
              ) : (
                <EmptyState
                  icon={Gamepad2}
                  title={tr("cheats_select_title", undefined, "Select a title")}
                  message={tr(
                    "cheats_select_title_hint",
                    undefined,
                    "Choose a game from the list to view available cheats",
                  )}
                />
              )}
            </div>
          </div>
        )}
      </ConnectionGate>

      {showBrowser && addr && (
        <RepoBrowser
          addr={addr}
          onDownloaded={() => void refresh()}
          onClose={() => setShowBrowser(false)}
        />
      )}
    </div>
  );
}

/** The engine switch and what it is doing right now, in one line. */
function EngineBar({
  host,
  status,
  runningName,
  onToggle,
  onReapply,
  onOpenRunning,
}: {
  host: string;
  status: CheatsStatusResponse;
  runningName: string | null;
  onToggle: () => void;
  onReapply: () => void;
  onOpenRunning: () => void;
}) {
  const tr = useTr();
  return (
    <div
      className={`flex flex-wrap items-center gap-3 rounded-[var(--radius-field)] border px-4 py-3 ${
        status.enabled
          ? "border-[var(--color-good)]/40 bg-[var(--color-good)]/5"
          : "border-[var(--color-border)] bg-[var(--color-surface-2)]"
      }`}
    >
      <Power
        size={18}
        className={status.enabled ? "text-[var(--color-good)]" : "text-[var(--color-muted)]"}
      />
      {/* On a phone the words keep the line: what plays and the buttons go below. */}
      <div className="min-w-0 flex-1 max-md:basis-[70%]">
        <div className="text-sm font-medium">
          {status.enabled
            ? tr("cheats_engine_on", undefined, "Cheat engine is on")
            : tr("cheats_engine_off", undefined, "Cheat engine is off")}
        </div>
        <div className="text-xs text-[var(--color-muted)]">
          {status.enabled
            ? tr(
                "cheats_engine_on_hint_v2",
                undefined,
                "Cheats you switch on apply to the running game, and when their game starts, also after the console restarts.",
              )
            : tr(
                "cheats_engine_off_hint_v3",
                undefined,
                "Switched-on cheats are saved but not applied. It turns on by itself when you switch a cheat on.",
              )}
        </div>
        {status.game_running && status.held && (
          <div className="mt-1 text-xs text-[var(--color-warn)]" data-testid="cheats-held">
            {tr(
              "cheats_held",
              undefined,
              "This game's cheats are paused: it closed right after they were applied. Switch one of its cheats to resume.",
            )}
          </div>
        )}
      </div>
      {status.game_running && (
        <button
          type="button"
          onClick={onOpenRunning}
          className="flex min-w-0 items-center gap-2 rounded-[var(--radius-field)] px-2 py-1 text-start hover:bg-[var(--color-surface-3)]"
        >
          <GameIcon host={hostOf(host)} titleId={status.game_title_id} size={32} />
          <span className="min-w-0">
            <span className="block text-[11px] text-[var(--color-muted)]">
              {tr("cheats_now_playing", undefined, "Now playing")}
            </span>
            <span className="block max-w-[14rem] truncate text-sm font-medium">
              {runningName || status.game_title_id}
            </span>
          </span>
        </button>
      )}
      {status.enabled && status.patches_total > 0 && (
        <span className="flex items-center gap-1 text-xs text-[var(--color-muted)]">
          <Zap size={12} />
          {tr("cheats_patches_count", { n: status.patches_total }, `${status.patches_total} patches applied`)}
        </span>
      )}
      {status.enabled && status.game_running && (
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<RotateCcw size={13} />}
          // Two lines on a phone: one ran past the edge in German and with large text.
          className="max-md:max-w-full max-md:[&>span]:whitespace-normal"
          onClick={onReapply}
          title={tr(
            "cheats_reapply_hint",
            undefined,
            "Read the cheat files on the PS5 again and re-apply the ones switched on. The console shows a notice on the TV.",
          )}
        >
          {tr("cheats_reapply", undefined, "Re-apply to running game")}
        </Button>
      )}
      <Button
        variant={status.enabled ? "secondary" : "primary"}
        size="sm"
        leftIcon={<Power size={13} />}
        onClick={onToggle}
      >
        {status.enabled
          ? tr("cheats_engine_turn_off", undefined, "Turn off")
          : tr("cheats_engine_turn_on", undefined, "Turn on")}
      </Button>
    </div>
  );
}
