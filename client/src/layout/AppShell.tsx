import { saveLastRoute } from "../lib/lastRoute";
import { UNSAFE_LocationContext, useLocation, useNavigate, useOutlet, type Location } from "react-router";
import { Activity, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Lock, Moon, RefreshCw, RotateCw, Search, Sun, WifiOff, X } from "lucide-react";
import { localNetworkBlocked, requestLocalNetwork } from "../lib/androidLocalNetwork";
import StatusBar from "./StatusBar";
import SessionBanner from "./SessionBanner";
import RemotePlayBanner from "./RemotePlayBanner";
import EngineDownBanner from "./EngineDownBanner";
import MovedConsoleBanner from "./MovedConsoleBanner";
import { useMovedConsoleWatch } from "../state/movedConsole";
import LinkDropBanner from "./LinkDropBanner";
import HelperUpdatePromptHost from "./HelperUpdatePrompt";
import { InstallAskHost } from "../components/InstallAskHost";
import { PairingDialog } from "../screens/Connection/PairingDialog";
import { ConsoleSwitcherBar } from "./ConsoleSwitcher";
import ActivityBar from "./ActivityBar";
import { WhatsNewOnLaunch } from "./UpdateToast";
import UpdateBanner from "./UpdateBanner";
import UpdateFinishing from "./UpdateFinishing";
import { TvModeReturnBar, useTvFrame } from "./TvModeFrame";
import { useWebUpdateStore } from "./WebUpdateToast";
import { Button } from "../components/Button";
import { SectionErrorBoundary } from "../components/ErrorBoundary";
import {
  useConnectionFrozen,
  useConnectionStore,
  EMPTY_HOST_RUNTIME,
  PS5_LOADER_PORT,
} from "../state/connection";
import { usePayloadPlaylistsStore } from "../state/payloadPlaylists";
import { log } from "../state/logs";
import { playlistResendsOurHelper } from "../lib/playlistOps";
import { startSaveBackupSync } from "../state/autoSaveBackup";
import { startPayloadUpdateNotices } from "../lib/payloadUpdateNotices";
import { useConsoleHandoff } from "./useConsoleHandoff";
import {
  autoRunStillLoaded,
  distinctPayloads,
  loadAutoRun,
  rememberAutoRun,
} from "../lib/autoLoaderGuard";
import { autoRunContext, consoleBootAndProcesses } from "../state/autoRunContext";
import { capturePayloadBlackBox } from "../lib/ps5Snapshot";
import {
  BLACK_BOX_SETTLE_MS,
  shouldCaptureBlackBox,
} from "../lib/payloadBlackBox";
import { startUpdateChecks, useUpdateStore } from "../state/update";
import { engineApi } from "../api/engine";
import { ddpStatus, payloadCheck, portCheck } from "../api/ps5";
import { keepAwakeTargets, powerFromCheck } from "../lib/consolePower";
import { sessionNeedsAttention } from "../lib/consoleSession";
import { installActivityWiring } from "../state/activityWiring";
import { installAndroidWidget } from "../lib/androidWidget";
import { installBgWork } from "../lib/bgWork";
import { installTaskWiring } from "../state/taskWiring";
import {
  ensureRosterMigrated,
  useRosterStore,
  useActiveProfile,
} from "../state/roster";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { useToastStore } from "../state/toasts";
import { isTauriEnv, safeUnlisten } from "../lib/tauriEnv";
import {
  agentsMayBeStale,
  mcpUrl,
  rememberAgentUrls,
  staleAgents,
  type AgentStatus,
} from "../screens/McpApi/model";
import { engineIsOnThisDevice } from "../state/engine";
import { trStatic } from "../lib/trStatic";
import { useRemotePlayStore } from "../state/remotePlay";
import { useDocumentVisible } from "../lib/visibility";
import { runScheduleAction, useScheduleRunner } from "../state/schedules";
import {
  pushNotification,
  runNotificationAutoPrune,
  useNotificationsStore,
} from "../state/notifications";
import { ensureOsNotificationPermission } from "../lib/osNotify";
import { powerTick } from "../api/ps5";
import { anyAwakeWork, awakeConsoles } from "../lib/awakeWork";
import { readConsoleTasks } from "../state/consoleTasks";
import { readConsoleSync } from "../state/consoleSync";
import { useTaskStore } from "../state/tasks";
import { transferScreenBusy } from "../lib/ps5Transfers";
import { bytesMoved } from "../lib/bytesMoved";
import { consoleBusy } from "../lib/usePoll";
import {
  autoRedeployDecision,
  checkShowsLiveHelper,
  helperAnsweredButUnusable,
  LIVE_HELPER_PATIENCE,
  liveHelperDecision,
  LOADER_SETTLE_MS,
  MAX_REDEPLOYS_WITHOUT_RECOVERY,
  REDEPLOY_GAVE_UP_RETRY_MS,
  redeployBrakeResets,
  gameOpen,
  redeployWhyFromOutcome,
  type RedeployAction,
} from "../lib/autoRedeploy";
import { noteRedeployWhy, useRedeployStatusStore } from "../state/redeployStatus";
import { bringUpStatusFor, useBringUpStore } from "../state/bringUp";
import { CommandPalette, openCommandPalette } from "../components/CommandPalette";
import { AppLogo } from "../components/AppLogo";
import { CaptureViewer } from "../components/CaptureViewer";
import NotificationInbox from "./NotificationInbox";
import { useTrayApply } from "../screens/Settings/TraySettings";
import { isDarkTheme, useThemeStore } from "../state/theme";
import { ShortcutsOverlay } from "../components/ShortcutsOverlay";
import { LocalPathPicker } from "../components/LocalPathPicker";
import { Toaster } from "../components/Toaster";
import { WakePasscodeHost } from "../components/WakePasscodeHost";
import { RemotePlayHost } from "./RemotePlayHost";
import { SelfPlayWatch } from "../screens/Play/SelfPlayLine";
import { SignInNeededHost } from "../components/SignInNeededHost";
import { LiveRegion } from "../components/LiveRegion";
import { SkipNav } from "../components/SkipNav";
import { TabBottomNav } from "./TabNav";
import Sidebar from "./Sidebar";
import NavigationControls from "./NavigationControls";
import { useWindowStatePersistence } from "../lib/windowState";
import {
  mgmtAddr,
  hostOf,
  PS5_AVA1_PORT,
} from "../lib/addr";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { useUploadQueueStore } from "../state/uploadQueue";
import {
  interruptedFsUploadHosts,
  resumeStoppedFsUploadOnWake,
} from "../state/fsUploadRuntime";
import { isDragOutCopy } from "../lib/dragOut";
import { keepMinionOff } from "../state/minionMemory";
import { syncHelperAtBootNow } from "../state/helperAtBootRuntime";
import { helperAtBootSettleMs, loadBootRecord } from "../lib/helperAtBoot";
import { startRosterShare } from "../state/rosterShare";
import { startStagedRelease } from "../lib/browserStaging";
import { startSharedPrefs } from "../lib/sharedPrefs";
import { startMeshShare } from "../lib/meshShare";
import { useMeshSync } from "./useMeshSync";
import { useNavSidebarStore, navListsFromStorage } from "../state/navSidebar";
import { UpdateCheckButton } from "./UpdateCheckButton";
import { useTransferStore } from "../state/transfer";
import { useUploadSettingsStore } from "../state/uploadSettings";
import {
  consoleSettingFor,
  defaultConsoleSettings,
  ensureConsoleSettingsMigrated,
  keepAwakeHosts,
  keepAwakeModesInUse,
  redeployActionForProfile,
} from "../state/consoleSettings";
import { ensurePayloadCurrent, lastEnsureOutcome } from "../lib/ensurePayloadCurrent";
import { loaderOpenSince, noteConsoleGone, noteHelperUp, unattendedSettle } from "../lib/loaderSettle";
import { clearHelperSend } from "../state/helperSend";
import { isHelperStopped, noteHelperAnswering } from "../state/helperStopped";
import { helperSendUnsettled } from "../lib/helperSendGate";
import { startAutoUpdateLoop } from "../state/helperAutoUpdate";
import { installPlayTimeAccumulator } from "../state/playTime";
import { installRunningWatch } from "../state/runningWatch";
import { useTr } from "../state/lang";
import { isAndroid, isMobile } from "../lib/platform";
import { localFs, storageAccessUsesPrompt } from "../api/localFs";
import { getAppVersion } from "../lib/appVersion";
import { GlobalPackageViewer } from "../components/GlobalPackageViewer";
import { IncomingShareSheet } from "../components/IncomingShareSheet";
import { OpenLinks } from "../components/OpenLinks";
import { dropTarget, usePackageViewer } from "../state/packageViewer";
import { installConvertRunner } from "../lib/convertQueueRunner";
import { recordAppEvent } from "../lib/appJournal";
import {
  engineAnsweredWithin,
  engineConfirmedDown,
  engineProbeVerdict,
  noteEngineAnswered,
  shellAnswerExpired,
} from "../lib/engineUnreachable";
import { engineDiagnose } from "../lib/engineDiagnosis";
import {
  nextCheckDelay,
  statusAfterMiss,
  STATUS_SLOW_REASON,
  UP_MISS_THRESHOLD,
  WAKE_WINDOW_MS,
  type CheckOutcome,
} from "../lib/statusSchedule";
import { onStatusRecheck } from "../lib/statusRecheck";
import { useConfirm } from "../components/ConfirmDialog";
import { startWebUiStaleWatch } from "../lib/webUiStale";
import { FriendsGuardHost } from "./FriendsGuard";

// The Convert queue builds through the Convert pipeline wherever the user is in the app.
installConvertRunner();

/** Background status polling for the engine + payload dots in the
 *  status bar. Runs for the lifetime of the app so the indicators
 *  reflect current state regardless of which screen is visible.
 *
 *  - Engine: localhost `/api/version`, every 5s. Fast; doesn't touch PS5.
 *  - Payload: the PS5's :9120 via `payload_check`, every 10s, and only
 *    when a host is configured (no point spamming DOWN probes against
 *    the default IP if the user hasn't entered theirs). */
/** Consecutive failed payload probes required before the UI flips a host from "up" to
 *  "down": lib/statusSchedule (three, spread over several seconds, so one busy or jittery
 *  check is absorbed). */
const PROBE_MISS_THRESHOLD = UP_MISS_THRESHOLD;

/** Same debounce, but while an upload to that console is in flight.
 *
 *  A saturating transfer starves the console's network stack: the mgmt-port
 *  poll starts timing out, and at the normal threshold two consecutive
 *  timeouts (20 s) are enough to declare a perfectly healthy helper "down".
 *  A user bundle showed this happening repeatedly at ~150 MB/s — even :9021,
 *  served by the ELF loader rather than our helper, timed out under the same
 *  load. Missed polls during a big upload are expected, not evidence of a
 *  dead helper, so require a full minute of silence before believing it. */
const PROBE_MISS_THRESHOLD_DURING_TRANSFER = 6;

/** Minimum gap between auto-loader fires for the same console. The auto-run
 *  playlist sends ELFs to the loader, which briefly drops the helper (a
 *  down→up flap); this window swallows that self-induced edge so the
 *  auto-loader can't re-trigger itself. A genuine reconnect past the window
 *  fires again. Comfortably longer than a typical short playlist. */
const AUTO_LOADER_COOLDOWN_MS = 90_000;

/** How often to re-attempt a helper redeploy on a console that's been
 *  observed DOWN. The poll itself runs every 10s, but the redeploy send
 *  is gated to this cadence so we don't spam :9021 on a console that's
 *  genuinely in rest mode (where every connect would hang to its
 *  timeout). ~30s is quick enough to feel instant after a wake, slow
 *  enough to be cheap while the PS5 is asleep. */
const AUTO_REDEPLOY_INTERVAL_MS = 30_000;


/** How long after the playlist ends its payloads are looked for: one-shot payloads have
 *  exited by then, so only the ones that stay are remembered. */
const AUTO_LOADER_SETTLE_MS = 20_000;

/** Consoles whose auto-loader playlist is sending right now. */
const autoLoadersRunning = new Set<string>();

/** When the auto-loader, and the resume of the uploads an outage stopped, last ran per console: a
 *  flapping helper must not loop either (useStatusPolling). */
const cooldownBook = {
  autoLoaderFiredAtRef: { current: {} as Record<string, number> },
  uploadResumeFiredAtRef: { current: {} as Record<string, number> },
};

/** Run the auto-loader's playlist on a console that just came up, unless this boot already
 *  ran it and what it loaded is still running (lib/autoLoaderGuard). */
async function runAutoLoaderOnce(
  key: string,
  host: string,
  playlistId: string,
  playlistName: string,
): Promise<void> {
  // Payload Manager's own boot list may have started the helper and still be loading the rest
  // (kstuff, ShadowMount+): sending into that loads a payload twice. As long as for a helper.
  const loaderSince = loaderOpenSince(host);
  const settled = loaderSince === undefined ? 0 : loaderSince + LOADER_SETTLE_MS - Date.now();
  if (settled > 0) {
    log.info("connection", `auto-loader: ${host} just started, waiting ${Math.round(settled / 1000)}s for its own payloads`);
    await new Promise((r) => setTimeout(r, settled));
    if (useConnectionStore.getState().runtimeByHost[key]?.payloadStatus !== "up") return;
  }
  const before = await consoleBootAndProcesses(host);
  if (autoRunStillLoaded(loadAutoRun(key), before.boot, before.names)) {
    log.info(
      "connection",
      `auto-loader: not running "${playlistName}" on ${host} — it already ran since this console started and its payloads are still loaded`,
    );
    return;
  }
  log.info("connection", `auto-loader: running "${playlistName}" on ${host}`);
  autoLoadersRunning.add(key);
  try {
    // Each step is checked too: nothing already running is sent again, and a kernel patcher
    // (kstuff) sent since this console started is never sent twice (lib/autoLoaderGuard).
    await usePayloadPlaylistsStore.getState().run(playlistId, host, PS5_LOADER_PORT, {
      auto: await autoRunContext(host, before),
    });
  } finally {
    autoLoadersRunning.delete(key);
  }
  await new Promise((r) => setTimeout(r, AUTO_LOADER_SETTLE_MS));
  const after = await consoleBootAndProcesses(host);
  if (after.boot !== null && after.names !== null) {
    rememberAutoRun(key, { bootEpochMs: after.boot, payloads: distinctPayloads(after.names) });
  }
}

function useStatusPolling() {
  const setStatus = useConnectionStore((s) => s.setStatus);
  const setHostStatus = useConnectionStore((s) => s.setHostStatus);
  const activeHost = useConnectionStore((s) => s.host);
  // Stable host-list key: ONLY the set of hosts (port-stripped, sorted), not
  // the full profile objects. The poller calls roster.noteSeen() on every
  // successful probe (updating last_seen_*), which replaces the profiles array;
  // depending on `profiles` here made that re-fire the effect → immediate
  // re-probe → noteSeen → … a payload_check STORM (dozens/sec) that exhausted
  // connections and knocked helpers offline (fatal with 2+ consoles). Keying
  // on just the host set means noteSeen no longer re-fires the poll.
  const hostsKey = useRosterStore((s) =>
    s.profiles
      .map((p) => (p.host ?? "").trim())
      .filter(Boolean)
      .sort()
      .join("|"),
  );
  const visible = useDocumentVisible();

  // Proactive health warnings — keyed PER HOST (the poll fans out over every
  // console), logged once per distinct condition so the bug bundle flags a
  // likely root cause (stale helper / no kernel R/W) before the user files.
  const appVersionRef = useRef<string | null>(null);
  const warnedMismatchRef = useRef<Record<string, string>>({});
  const warnedNoUcredRef = useRef<Record<string, boolean>>({});
  // Consecutive failed-probe counter per host. Used to debounce the up→down
  // transition: a single missed 10s poll (busy mgmt thread during a Library
  // scan, momentary network jitter) shouldn't flash "Helper isn't running"
  // when the helper is actually alive. Require N misses in a row first.
  const missCountRef = useRef<Record<string, number>>({});
  /** Per host: the last probe yielded no console verdict because OUR side
   *  failed — the engine didn't answer, or the IPC plumbing itself threw.
   *  Distinct from "the console is down". Kept so the transition is logged
   *  once instead of every 10s. */
  const blindProbeRef = useRef<Record<string, boolean>>({});
  /** Last `bytesSent` seen for each console's in-flight upload.
   *  Lets the poller use transfer progress as a liveness signal instead
   *  of competing with the very upload it is trying to monitor. */
  const transferProgressRef = useRef<Record<string, number>>({});
  // Auto-loader: last wall-clock ms we auto-ran the playlist for a host, used
  // to suppress re-triggering. The playlist itself sends ELFs to the loader,
  // which momentarily drops the helper (down→up flap) — without a cooldown
  // that flap would re-fire the auto-loader in a loop. One fire per cooldown
  // window per host; a genuine later reconnect (past the window) fires again.
  // Both this and the wake resume's are kept for the app's lifetime (cooldownBook), as
  // redeployBook below is: each console tab has its own copy of this hook, and a switch of tab
  // started a new window.
  /** Per host: quick checks until this time (a wake was sent, the network came back). */
  const wakeUntilRef = useRef<Record<string, number>>({});
  // Load the saved queue at startup, not when a Queue panel first mounts:
  // installs from any screen go into it, and must never race the load.
  useEffect(() => {
    if (!useUploadQueueStore.getState().loaded) {
      void useUploadQueueStore.getState().hydrate();
    }
  }, []);
  // A Files upload the app closed or crashed in the middle of was saved: say so once, with
  // the way back to its Resume button.
  const trNotice = useTr();
  useEffect(() => {
    // Each console has its own copy of this shell: said once for the app, not at every switch.
    if (interruptedUploadTold) return;
    interruptedUploadTold = true;
    if (interruptedFsUploadHosts().length === 0) return;
    pushNotification(
      "info",
      trNotice(
        "fs_upload_interrupted_notice",
        undefined,
        "A copy to the PS5 was interrupted. Open Files to resume it.",
      ),
      { link: "/files" },
    );
    // Once, at startup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void getAppVersion()
      .then((v) => {
        appVersionRef.current = v;
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let misses = 0;
    // The probe is missing while the engine answers something else: journaled once per spell.
    let starved = false;
    // Since when only the shell has vouched for the engine in this spell (0: it has not).
    let shellVouchedSince = 0;
    const tick = async () => {
      const up = await engineApi.ping();
      if (cancelled) return;
      const before = useConnectionStore.getState().engineStatus;
      misses = up ? 0 : misses + 1;
      if (up) {
        noteEngineAnswered();
        starved = false;
        shellVouchedSince = 0;
      }
      // One slow probe is not an engine that went away: ask again in a second first.
      if (engineProbeVerdict(before, up, misses) === null) {
        timer = setTimeout(tick, 1000);
        return;
      }
      // The engine starts with the window and can take a few seconds (Windows, many consoles):
      // until it has answered once, a miss inside the grace period is "starting", not "down"
      // (#515: the red banner flashed on every launch). A failed start or a crash is reported
      // by the shell itself (engineStartupEvents) and shows at once.
      const starting = !up && before === "unknown" && engineStartupGrace();
      // A probe that missed is not yet an engine that is down (#1002): believed only when
      // nothing else heard from the engine lately and the shell cannot reach it either.
      if (!up && !starting && before !== "down") {
        const heardLately = engineAnsweredWithin();
        const down = await engineConfirmedDown({
          heardLately,
          shellProbe:
            isTauriEnv() && !shellAnswerExpired(shellVouchedSince)
              ? async () => (await engineDiagnose()).answering
              : null,
        });
        if (cancelled) return;
        if (!down) {
          // Only the shell's word runs out: an answer the window itself got is the real thing.
          if (!heardLately && !shellVouchedSince) shellVouchedSince = Date.now();
          if (!starved) {
            starved = true;
            recordAppEvent({
              cat: "app",
              level: "warn",
              code: "engine_probe_starved",
              msg: "the window's engine probe missed while the engine answers: not shown as unreachable",
            });
          }
          timer = setTimeout(tick, 2000);
          return;
        }
      }
      if (!starting) {
        // Only the changes go to the journal: "unreachable" and "reachable again".
        if (up && before === "down")
          recordAppEvent({ cat: "app", level: "info", code: "engine_up", msg: "engine reachable again" });
        if (!up && before !== "down")
          recordAppEvent({ cat: "app", level: "error", code: "engine_down", msg: "engine unreachable" });
        setStatus({
          engineStatus: up ? "up" : "down",
          ...(up ? { engineError: null } : {}),
        });
      }
      timer = setTimeout(tick, starting ? 1000 : 5000);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [setStatus, visible]);

  useEffect(() => {
    if (!visible) return;
    // FAN OUT: poll every known console (all roster profiles + the active
    // host), so each tab shows live status — not just the active one.
    // setHostStatus keys results by host and mirrors the active console to the
    // flat fields the screens read, so the old per-host carryover/stale-host
    // machinery is no longer needed (each host owns its own slot).
    const hosts = Array.from(
      new Set(
        [...hostsKey.split("|"), ...(activeHost ? [activeHost] : [])]
          .map((h) => (h ?? "").trim())
          .filter((h) => h.length > 0),
      ),
    );
    if (hosts.length === 0) {
      setStatus({
        payloadStatus: "unknown",
        payloadStatusHost: null,
        payloadVersion: null,
        ps5Kernel: null,
        ucredElevated: null,
        priorInstance: null,
      });
      return;
    }
    let cancelled = false;
    // Prune per-host bookkeeping for consoles that left the roster, so these
    // refs don't accumulate dead keys across a long session of adding/removing
    // PS5s. Keyed the same way as the refs (hostOf-normalized).
    const liveKeys = new Set(hosts.map((h) => hostOf(h) || "_"));
    for (const ref of [
      cooldownBook.autoLoaderFiredAtRef,
      missCountRef,
      transferProgressRef,
      warnedMismatchRef,
      warnedNoUcredRef,
      blindProbeRef,
      wakeUntilRef,
    ]) {
      for (const k of Object.keys(ref.current)) {
        if (!liveKeys.has(k)) delete ref.current[k];
      }
    }
    // And what was known about it: the same address added again starts as "checking", not with
    // the old "not reachable" (which would also skip the checks that confirm a "down").
    const known = useConnectionStore.getState().runtimeByHost;
    const gone = Object.keys(known).filter((k) => k !== "_" && !liveKeys.has(k));
    if (gone.length > 0) {
      useConnectionStore.setState((s) => {
        const next = { ...s.runtimeByHost };
        for (const k of gone) delete next[k];
        return { runtimeByHost: next };
      });
    }
    const isActive = (key: string) =>
      key === (hostOf(useConnectionStore.getState().host) || "_");
    const probeOne = async (probedHost: string): Promise<CheckOutcome> => {
      const key = hostOf(probedHost) || "_";
      // ── Transfer progress IS the liveness signal ────────────────────
      //
      // While an upload to this console is moving bytes, polling it is both
      // redundant and harmful. Redundant because shards landing on :9120
      // prove the helper is alive far better than a probe does. Harmful
      // because a saturating upload starves the console's network stack —
      // a user bundle showed a 150 MB/s upload making even :9021 (the ELF
      // loader, a different program) time out — so the probe times out,
      // the helper is wrongly declared "down", and a redeploy lands on top
      // of a perfectly healthy transfer and kills it.
      //
      // So: if the byte count advanced since the last tick, mark the host
      // up and skip the probe entirely. That removes the probe's own
      // contention during exactly the window where the console can least
      // afford it. If the count has NOT advanced, the transfer may
      // genuinely be stuck, and we fall through to a real probe.
      if (consoleBusy(probedHost)) {
        const sent = bytesMoved(key);
        const prevSent = transferProgressRef.current[key];
        // Any CHANGE counts as proof of life, not just an increase: a
        // resumed attempt restarts the byte count lower, and that still
        // means the console is receiving.
        if (sent !== null && sent !== prevSent) {
          transferProgressRef.current[key] = sent;
          missCountRef.current[key] = 0;
          setHostStatus(probedHost, { payloadStatus: "up", power: "awake" });
          if (isActive(key)) setStatus({ payloadProbing: false });
          return "up";
        }
      } else {
        delete transferProgressRef.current[key];
      }
      try {
        const s = await payloadCheck(probedHost);
        if (cancelled) return "blind";
        const prev =
          useConnectionStore.getState().runtimeByHost[key] ??
          EMPTY_HOST_RUNTIME;
        // Transient miss: keep this host's last-known version/kernel/ucred
        // rather than blanking the UI on a single dropped poll.
        const carryOver = !s.reachable;
        // ── An engine outage is not a console outage ────────────────────
        //
        // Every console verdict comes from the engine: it is the only thing
        // that speaks STATUS to the console. So when the engine never
        // answered (dead, restarting, or too busy to reply in 5s), the
        // console's state is simply UNKNOWN — and a DOWN recorded here is
        // doubly dangerous. It is unretractable, because the next probe
        // needs the same engine that is missing, so nothing can ever flip
        // the host back to "up"; and it arms the auto-redeploy loop below,
        // which pushes a fresh ELF at :9021 every 30s. Each push kills the
        // running helper, so the console reads as down again — forever.
        //
        // That is exactly how both consoles were taken out on 2026-09-14: a
        // ~6 minute engine outage (self-inflicted, during a dev restart) put
        // 10 redeploys into each console (Phat :9021 1789424190→…478, Pro
        // 1789424255→…545 per /data/ps5upload/stderr.log) until they stopped
        // answering and had to be rebooted. Leave the last known status
        // alone and log the real culprit instead.
        if (carryOver && !s.engineReachable) {
          if (blindProbeRef.current[key] !== true) {
            blindProbeRef.current[key] = true;
            log.warn(
              "connection",
              `engine unreachable — ${probedHost}'s state is unknown, not down`,
            );
          }
          if (isActive(key)) setStatus({ payloadProbing: false });
          return "blind";
        }
        // The helper is there and talking, only slow to answer (a long scan): no verdict
        // either way. Holding what was known keeps a busy console from reading as "down".
        if (carryOver && s.reason === STATUS_SLOW_REASON) {
          if (isActive(key)) setStatus({ payloadProbing: false });
          return "blind";
        }
        if (blindProbeRef.current[key]) {
          blindProbeRef.current[key] = false;
          log.info("connection", `probes working again (${probedHost})`);
        }
        // Debounce up→down: a reachable probe clears the miss counter; an
        // unreachable one only flips to "down" after MISS_THRESHOLD misses in
        // a row, so one busy/jittery poll holds the last-known "up".
        let newStatus: "up" | "down" | "unknown";
        let outcome: CheckOutcome;
        // Awake, in rest mode or not answering, from the same reply (lib/consolePower).
        const power = powerFromCheck(s) ?? prev.power;
        if (power !== prev.power && (power === "rest" || prev.power === "rest")) {
          log.info(
            "connection",
            power === "rest"
              ? `${probedHost} is in rest mode`
              : `${probedHost} is out of rest mode (${power})`,
          );
        }
        // A console that answers but wants pairing HAS a helper
        // running: calling it down would arm the auto-redeploy loop below against a live
        // console. Only the session state says what the person has to do about it.
        // The one record every helper send reads (lib/loaderSettle): a console seen answering is not
        // one that is starting; one in rest mode or not answering at all will start again later.
        // Only what this reply said, never a carried-over state: an old "unreachable" would keep
        // the record starting over and the send waiting forever.
        const saidNow = powerFromCheck(s);
        if (s.reachable) noteHelperUp(probedHost);
        else if (saidNow === "rest" || saidNow === "unreachable") noteConsoleGone(probedHost);
        if (s.reachable || sessionNeedsAttention(s.session)) {
          missCountRef.current[key] = 0;
          newStatus = "up";
          outcome = "up";
          // What the console's own page has running, for Activity (#658): one small read with
          // this tick, and only when the helper can answer it.
          if (s.reachable && !sessionNeedsAttention(s.session)) {
            void readConsoleTasks(probedHost);
            // Who uses what on it (leases), from the engine's cached picture of that console.
            void readConsoleSync(probedHost);
          }
          // A helper answering well after the user stopped it was started another way: the
          // console is not "stopped by you" any more (state/helperStopped).
          if (noteHelperAnswering(probedHost))
            log.info("connection", `${probedHost}'s helper is running again — no longer marked stopped`);
        } else if (power === "rest") {
          // The console said it is asleep (DDP 620): that is not a dropped poll to ride
          // out, and the helper died with the sleep. Down now, calmly (the screens say
          // "in rest mode", not "helper isn't running").
          missCountRef.current[key] = PROBE_MISS_THRESHOLD;
          newStatus = "down";
          outcome = "rest";
        } else {
          const misses = (missCountRef.current[key] ?? 0) + 1;
          missCountRef.current[key] = misses;
          const threshold = transferScreenBusy(probedHost)
            ? PROBE_MISS_THRESHOLD_DURING_TRANSFER
            : PROBE_MISS_THRESHOLD;
          // Not believed until confirmed: a console not yet seen this run stays "checking"
          // through a few quick checks, one that was up holds through a few slower ones. One
          // failed check is never "Helper isn't running" (lib/statusSchedule).
          newStatus = statusAfterMiss(prev.payloadStatus, misses, { upThreshold: threshold });
          outcome = "miss";
        }
        // A helper that came up late: the "has not answered yet" its send ended with is over.
        if (newStatus === "up" && prev.payloadStatus !== "up") clearHelperSend(probedHost);
        // Keep a copy of the helper's own logs every time it arrives at "up" —
        // including the first sighting after the app starts, which the
        // transition log below deliberately skips. A helper that dies soon
        // after starting is gone again before anyone can file a report, and
        // the report can only read logs through the helper; the new instance
        // can still read the files its predecessor left.
        //
        // Not at the instant it comes up, though. Reading then was followed,
        // every time, by the helper dropping mid-reply (FW 12.70 report,
        // 2026-09-23: up, first read reset 114 ms later, the port refused 27 ms
        // after that). Let it settle, and read only if it is still up.
        if (
          newStatus === "up" &&
          prev.payloadStatus !== "up" &&
          shouldCaptureBlackBox(probedHost, Date.now())
        ) {
          const captureHost = probedHost;
          const captureWhenSettled = () => {
            const now =
              useConnectionStore.getState().runtimeByHost[key];
            if (now?.payloadStatus !== "up") return;
            // #1006: "up" is stale while a helper is being sent or is still starting.
            if (helperSendUnsettled(captureHost)) {
              window.setTimeout(captureWhenSettled, BLACK_BOX_SETTLE_MS);
              return;
            }
            if (transferScreenBusy(captureHost)) return;
            void capturePayloadBlackBox(captureHost);
          };
          window.setTimeout(captureWhenSettled, BLACK_BOX_SETTLE_MS);
        }
        // Log only on an up<->down TRANSITION (not every poll).
        if (
          prev.payloadStatus !== "unknown" &&
          prev.payloadStatus !== newStatus
        ) {
          if (newStatus === "down")
            log.warn("connection", `helper went DOWN on ${probedHost}`);
          else {
            log.info("connection", `helper came UP on ${probedHost}`);
            // Auto-loader: a genuine cold→ready edge on this console (the
            // `prev !== "unknown"` guard above means this does NOT fire when
            // the app launches and finds the helper already up — only after a
            // real reconnect or first-time-setup completion). Run the chosen
            // playlist against the console that just came up, once per
            // cooldown window so the playlist's own loader sends don't loop.
            const pl = usePayloadPlaylistsStore.getState();
            const cfg = pl.autoLoader;
            const auto = cfg.playlistId
              ? pl.playlists.find((p) => p.id === cfg.playlistId)
              : undefined;
            const firedAt = cooldownBook.autoLoaderFiredAtRef.current[key] ?? 0;
            const onCooldown = Date.now() - firedAt < AUTO_LOADER_COOLDOWN_MS;
            // A playlist that re-sends OUR OWN helper cannot run here. This
            // edge fires the moment the helper reports UP, so sending it again
            // makes the new instance take over from the running one, shutting
            // that one down and dropping the connection — which produces
            // another edge, which fires this again. Refuse and say so, rather
            // than leaving someone chasing a connection that drops every time
            // they touch the app.
            const selfSend = auto
              ? playlistResendsOurHelper(auto.steps)
              : null;
            if (cfg.enabled && auto && auto.steps.length > 0 && !onCooldown && !selfSend) {
              cooldownBook.autoLoaderFiredAtRef.current[key] = Date.now();
              void runAutoLoaderOnce(key, probedHost, auto.id, auto.name);
            } else if (cfg.enabled && selfSend) {
              log.warn(
                "connection",
                `auto-loader: not running "${auto?.name}" — step "${selfSend.path || selfSend.payloadId}" ` +
                  `sends ps5upload's own helper, which would take over the running one and drop this connection. ` +
                  `Remove that step; the helper is already up whenever this runs.`,
              );
            } else if (cfg.enabled) {
              // Enabled but didn't fire — record WHY, so "the auto-loader
              // didn't run" reports have a trace instead of silence.
              const why = !auto
                ? "no playlist selected"
                : auto.steps.length === 0
                  ? "playlist is empty"
                  : "within cooldown window";
              log.info(
                "connection",
                `auto-loader skipped on ${probedHost}: ${why}`,
              );
            }

            // Wake-recovery upload resume. The helper just came back (a real
            // reconnect edge — the `prev !== "unknown"` guard above excludes
            // app launch). A standby that outlasted the queue's own in-loop
            // recovery budget (3 attempts, ~2 min) left rows terminally
            // failed; re-drive the connection-class ones now that the console
            // answers again, so an overnight-interrupted upload finishes on
            // wake with no manual Retry. Gated by a per-host cooldown (a
            // flapping helper must not loop the queue) and skipped while a
            // transfer is live, matching the redeploy guard. The store no-ops
            // unless the `autoResume` setting is on.
            const resumedAt = cooldownBook.uploadResumeFiredAtRef.current[key] ?? 0;
            const resumeCooling =
              Date.now() - resumedAt < AUTO_LOADER_COOLDOWN_MS;
            if (!resumeCooling && !transferScreenBusy(probedHost)) {
              cooldownBook.uploadResumeFiredAtRef.current[key] = Date.now();
              // A Files-screen upload the outage stopped carries on the same way.
              if (resumeStoppedFsUploadOnWake(probedHost))
                log.info(
                  "connection",
                  `wake resume: carrying on with the Files upload on ${probedHost}`,
                );
              void useUploadQueueStore
                .getState()
                .resumeFailedRecoverable(probedHost)
                .then((n) => {
                  if (n > 0)
                    log.info(
                      "connection",
                      `wake resume: re-driving ${n} interrupted upload(s) on ${probedHost}`,
                    );
                });
            }
          }
        }
        setHostStatus(probedHost, {
          payloadStatus: newStatus,
          payloadVersion: carryOver ? prev.payloadVersion : s.payloadVersion,
          ps5Kernel: carryOver ? prev.ps5Kernel : s.ps5Kernel,
          ucredElevated: carryOver ? prev.ucredElevated : s.ucredElevated,
          priorInstance: carryOver ? prev.priorInstance : s.priorInstance,
          // The one probe's verdict. Never carried over: a stale "connected" would
          // hide a console that needs pairing.
          session: s.session,
          power,
          // From this reply only: a helper too old for this app, not nothing listening (#877).
          helperTooOld: !s.reachable && s.helperTooOld === true,
          loader: s.loader ?? null,
        });
        // Clear the active console's "rechecking…" flag once its probe lands.
        if (isActive(key)) setStatus({ payloadProbing: false });
        const verdict = outcome;
        // The install daemon (:9115) is no longer pre-armed or liveness-polled
        // from the client — the engine brings it up per-install during
        // `POST /api/pkg/install` and restores the main payload afterward.
        if (s.reachable) {
          // Update the matching roster row's cached firmware/payload.
          const roster = useRosterStore.getState();
          const prof = roster.profiles.find(
            (p) => (hostOf(p.host) || "_") === key,
          );
          if (prof)
            roster.noteSeen(prof.id, {
              kernel: s.ps5Kernel,
              payload: s.payloadVersion,
            });
          // Health: stale helper (per host).
          const av = appVersionRef.current;
          if (av && s.payloadVersion && s.payloadVersion !== av) {
            const k = `${key}:${s.payloadVersion}`;
            if (warnedMismatchRef.current[key] !== k) {
              warnedMismatchRef.current[key] = k;
              log.warn(
                "health",
                `helper version ${s.payloadVersion} != app ${av} on ${probedHost} — reload the payload (Connection → Replace)`,
              );
            }
          }
          // Health: no kernel R/W (per host); reset when it returns.
          if (s.ucredElevated === false) {
            if (!warnedNoUcredRef.current[key]) {
              warnedNoUcredRef.current[key] = true;
              log.warn(
                "health",
                `kernel R/W unavailable on ${probedHost} (kstuff not loaded) — some install/launch features degraded`,
              );
            }
          } else if (s.ucredElevated === true) {
            warnedNoUcredRef.current[key] = false;
          }
        }
        return verdict;
      } catch (e) {
        if (cancelled) return "blind";
        const prev =
          useConnectionStore.getState().runtimeByHost[key] ??
          EMPTY_HOST_RUNTIME;
        // The probe didn't complete — `payloadCheck` answers with a verdict
        // object in both the Tauri and the browser build, so an exception
        // here means the plumbing broke (IPC/serialization), not that the
        // console refused us. There is no evidence about the console, so
        // record none. This used to count as a miss and flip the host to
        // "down" after the threshold, which is how a broken engine turned
        // into an unrecoverable DOWN and a redeploy loop (2026-09-14).
        if (blindProbeRef.current[key] !== true) {
          blindProbeRef.current[key] = true;
          log.warn(
            "connection",
            `probe of ${probedHost} failed (${e instanceof Error ? e.message : String(e)}) — console state unchanged (${prev.payloadStatus}), not marking it down`,
          );
        }
        if (isActive(key)) setStatus({ payloadProbing: false });
        return "blind";
      }
    };
    // Each console on its own timer: asked again soon while a check said nothing or a failure
    // is being confirmed, every 10 s once settled (lib/statusSchedule). Never two checks of
    // one console at once; a request that arrives during one runs right after it.
    const timers: Record<string, ReturnType<typeof setTimeout>> = {};
    const running = new Set<string>();
    const again = new Set<string>();
    const blindStreak: Record<string, number> = {};
    const lastRun: Record<string, number> = {};
    const run = async (probedHost: string): Promise<void> => {
      const key = hostOf(probedHost) || "_";
      if (running.has(key)) {
        again.add(key);
        return;
      }
      clearTimeout(timers[key]);
      running.add(key);
      lastRun[key] = Date.now();
      let outcome: CheckOutcome;
      try {
        outcome = await probeOne(probedHost);
      } catch {
        outcome = "blind";
      } finally {
        running.delete(key);
      }
      if (cancelled) return;
      blindStreak[key] = outcome === "blind" ? (blindStreak[key] ?? 0) + 1 : 0;
      const rt = useConnectionStore.getState().runtimeByHost[key];
      const delay = again.delete(key)
        ? 0
        : nextCheckDelay({
            outcome,
            status: rt?.payloadStatus ?? "unknown",
            streak: outcome === "blind" ? blindStreak[key] : (missCountRef.current[key] ?? 0),
            engineStarting:
              useConnectionStore.getState().engineStatus !== "up" && engineStartupGrace(),
            transferring: transferScreenBusy(probedHost),
            wakeUntil: wakeUntilRef.current[key],
            selected: isActive(key),
          });
      timers[key] = setTimeout(() => void run(probedHost), delay);
    };
    // The last state each console was seen in, while its first check runs: its helper version
    // and kernel from the roster (the light itself says "Checking…" until the check answers).
    const seen = useRosterStore.getState().profiles;
    for (const h of hosts) {
      const key = hostOf(h) || "_";
      if (useConnectionStore.getState().runtimeByHost[key]) continue;
      const p = seen.find((x) => (hostOf(x.host) || "_") === key);
      if (p?.last_seen_payload || p?.last_seen_kernel)
        setHostStatus(h, {
          payloadVersion: p.last_seen_payload ?? null,
          ps5Kernel: p.last_seen_kernel ?? null,
        });
    }
    // Every console at once, right away.
    for (const h of hosts) void run(h);
    const recheck = (only: string | undefined, wake: boolean, minGapMs: number) => {
      for (const h of hosts) {
        const key = hostOf(h) || "_";
        if (only && key !== (hostOf(only) || "_")) continue;
        if (wake) wakeUntilRef.current[key] = Date.now() + WAKE_WINDOW_MS;
        // Focus can come and go quickly; a console just asked is not asked again.
        if (Date.now() - (lastRun[key] ?? 0) < minGapMs) continue;
        void run(h);
      }
    };
    const offRecheck = onStatusRecheck((r) => recheck(r.host, !!r.wake, 0));
    // Back to the window: what changed while away shows now, not at the next round.
    const onFocus = () => recheck(undefined, false, 3000);
    // A network that comes back (Wi-Fi, a laptop waking): every console, often, for a while.
    const onOnline = () => recheck(undefined, true, 0);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      for (const t of Object.values(timers)) clearTimeout(t);
      offRecheck();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [hostsKey, activeHost, setHostStatus, setStatus, visible]);
}

/** Auto-redeploy the bundled helper to a console that's gone DOWN.
 *
 *  Why this exists: the PS5's payload is torn down every time the console
 *  rests (Sony kills userspace on suspend), and after a wake the helper is
 *  simply gone — no `down→up` edge fires to bring it back, because nothing
 *  re-sends it. The user had to click Connect → Send again after every rest,
 *  and in the meantime the fan threshold reset to default (the pinned value
 *  only takes effect once the helper is back and its watcher re-arms from
 *  fan_threshold.conf). Same after a network blip that dropped the TCP probe
 *  long enough to flip DOWN.
 *
 *  So while the app is open and a console we care about is DOWN, we
 *  periodically push the bundled ELF to :9021. While the PS5 is asleep the
 *  connect just fails (cheap); the moment it wakes, one of these sends lands,
 *  the helper boots, the boot-time fan restore re-applies the threshold, and
 *  the next poll sees it UP — at which point this loop skips it. No user
 *  action needed.
 *
 *  Brakes on the loop, because it pushes ELFs at a console that may be
 *  perfectly healthy. Every delivered ELF kills the running helper, so a
 *  deploy that fires when it shouldn't is not a no-op — it is the thing that
 *  breaks the console. Three of them in a row with no recovery is enough:
 *  the loop stops and reports. (2026-09-14: without that brake, a ~6 minute
 *  engine outage — which the poller misread as both consoles being down —
 *  sent 10 helpers to each console and left them unresponsive.)
 *
 *  - Native-only: a browser session has no bundled ELF to push.
 *  - Honors the `autoRedeployOnWake` setting (default ON).
 *  - One in-flight redeploy per host (no pile-up if a 9021 connect hangs).
 *  - Re-probes before sending: a console that answers is left alone, and an
 *    engine that can't be reached has no verdict to justify a send.
 *  - Gated to AUTO_REDEPLOY_INTERVAL_MS per host so a sleeping PS5 isn't
 *    bombarded with connect attempts.
 *  - Stops after MAX_REDEPLOYS_WITHOUT_RECOVERY delivered helpers with no
 *    "up" verdict in between; re-arms on any "up".
 *  - Pauses when the window is hidden (matches the poller). */
/** The redeploy loop's per-console bookkeeping (see the hook below for each field). Kept for the
 *  app's lifetime, not in the hook: every console tab has its own tree and so its own copy of the
 *  hook, and with the counts in refs a console's first visit started them at zero. The brake
 *  (MAX_REDEPLOYS_WITHOUT_RECOVERY) then allowed that many more helpers per tree, and
 *  "Bring up automatically" could run the bring-up again for a console already up this boot. */
const redeployBook = {
  // Last wall-clock send attempt, and whether a send is in flight now.
  lastAttemptRef: { current: {} as Record<string, number> },
  inFlightRef: { current: {} as Record<string, boolean> },
  // Consecutive ELFs actually DELIVERED to :9021 without the helper ever
  // reporting back up. A failed send (console asleep, loader refused) does not
  // count — that's the rest-mode case this loop exists for, and it must keep
  // trying through an all-night standby. A delivered send that doesn't produce
  // an up verdict means we are the problem, not the console.
  deliveredRef: { current: {} as Record<string, number> },
  // When the last of those was delivered: past the brake, one more goes a while later
  // (REDEPLOY_GAVE_UP_RETRY_MS) instead of never.
  lastDeliveredRef: { current: {} as Record<string, number> },
  // Consecutive ticks a console was left alone because its helper still
  // accepted connections (see liveHelperDecision).
  liveHoldsRef: { current: {} as Record<string, number> },
  // The settle wait last logged per console (lib/loaderSettle keeps when the loader opened).
  settleLoggedRef: { current: {} as Record<string, number> },
  // Consoles whose helper read up since they were last seen switched off (or since the app
  // started): "Bring up automatically" runs the whole bring-up only for the others (#479).
  upThisBootRef: { current: {} as Record<string, boolean> },
  unreachableTicksRef: { current: {} as Record<string, number> },
};

function useAutoRedeployDownHelpers() {
  const visible = useDocumentVisible();
  // The bring-up's own messages (pairing, loader stuck) in the user's language.
  const tr = useTr();
  const trRef = useRef(tr);
  useEffect(() => {
    trRef.current = tr;
  }, [tr]);
  useEffect(() => {
    if (!visible) return;
    if (!isTauriEnv()) return;
    let cancelled = false;

    const tryRedeploy = async (host: string, action: Exclude<RedeployAction, "none">) => {
      const key = hostOf(host) || host;
      if (redeployBook.inFlightRef.current[key]) return;
      const now = Date.now();
      if (now - (redeployBook.lastAttemptRef.current[key] ?? 0) < AUTO_REDEPLOY_INTERVAL_MS)
        return;
      redeployBook.lastAttemptRef.current[key] = now;
      redeployBook.inFlightRef.current[key] = true;
      try {
        // ── Price of admission: a fresh verdict that the console is gone ──
        //
        // The "down" that woke this loop was read up to 15s ago and can be
        // stale by now (a helper that finished booting, a console that just
        // woke). Pushing on a stale verdict is not harmless — the send kills
        // the running helper — so ask the console right now, and only send if
        // the ENGINE answered and said the console did not. An engine that
        // can't be reached holds the send: it has no verdict to give, and its
        // absence is not evidence about the console.
        let fresh: Awaited<ReturnType<typeof payloadCheck>>;
        try {
          fresh = await payloadCheck(host);
        } catch {
          // No verdict at all. Hold; the poller will try again.
          return;
        }
        if (cancelled) return;
        if (checkShowsLiveHelper(fresh)) {
          // A helper that answered in a way this app cannot use (another app version's, older or
          // newer) is running too: never replaced unattended, and the screen says why (12.6.15).
          const unusable = !fresh.reachable && !sessionNeedsAttention(fresh.session) && helperAnsweredButUnusable(fresh);
          noteRedeployWhy(host, unusable ? { kind: "answering" } : null);
          log.info(
            "connection",
            fresh.reachable || sessionNeedsAttention(fresh.session)
              ? `auto-redeploy: ${host} answered a fresh probe — nothing to restore (the down verdict was stale)`
              : unusable
                ? `auto-redeploy: ${host} runs a helper this app cannot use (${fresh.reason ?? "too old"}) — left running; Send helper replaces it`
                : `auto-redeploy: ${host}'s helper is running but slow to answer (a weak network?) — not sending another over it`,
          );
          return;
        }
        if (!fresh.engineReachable) {
          log.warn(
            "connection",
            `auto-redeploy: holding off on ${host} — the engine is unreachable, so it cannot say whether the console needs a helper`,
          );
          return;
        }
        // Asleep (DDP 620): nothing to send to until it wakes, and no port probes either.
        if (powerFromCheck(fresh) === "rest") {
          noteRedeployWhy(host, null);
          useConnectionStore.getState().setHostStatus(host, { power: "rest" });
          return;
        }
        // ── A helper that still owns our ports is alive ─────────────────
        //
        // STATUS can fail while the helper runs (one listener down, a busy
        // accept loop). A push then starts a new instance that takes over
        // from the live one and drops the connection again. Plain TCP
        // connects only, never an RPC.
        const portsOpen = (
          await Promise.all(
            [PS5_AVA1_PORT].map((port) =>
              portCheck(hostOf(host) || host, port).catch(() => false),
            ),
          )
        ).some(Boolean);
        if (cancelled) return;
        const held = redeployBook.liveHoldsRef.current[key] ?? 0;
        if (liveHelperDecision({ portsOpen }) === "hold") {
          redeployBook.liveHoldsRef.current[key] = held + 1;
          noteRedeployWhy(host, { kind: held < LIVE_HELPER_PATIENCE ? "alive" : "answering" });
          if (held === 0) {
            log.warn(
              "connection",
              `auto-redeploy: holding off on ${host} — the helper is not answering STATUS, ` +
                `but its ports still accept connections, so it is running. Sending another ` +
                `would replace it and drop the connection.`,
            );
          }
          return;
        }
        redeployBook.liveHoldsRef.current[key] = 0;
        // ── A loader that just appeared belongs to a console still booting ──
        //
        // The jailbreak's autoloader brings elfldr up before kstuff and the rest
        // of its chain; a helper pushed into that window lands before the
        // kernel patches it relies on and crashed an FW 11.40 console three
        // times out of three. Wait until :9021 has been open a while.
        // Payload Manager does not count: nothing is launched through it unasked (#903). With
        // :9021 closed the screen says so, and Send helper still works.
        const loaderOpen = await portCheck(hostOf(host) || host, PS5_LOADER_PORT).catch(() => false);
        if (cancelled) return;
        // Payload Manager starts the helper at boot here: give its boot list time first.
        const settleMs = helperAtBootSettleMs(loadBootRecord(host));
        // The record every send path shares (lib/loaderSettle): a queue's recovery waits the same.
        const settle = unattendedSettle(host, loaderOpen, settleMs);
        if (settle.state === "closed") {
          // Nothing can take the helper; a send could only fail. Said on the screen, not silently.
          noteRedeployWhy(host, { kind: "loader-closed" });
          return;
        }
        if (settle.state === "settle") {
          if (redeployBook.settleLoggedRef.current[key] !== settle.sendAt) {
            redeployBook.settleLoggedRef.current[key] = settle.sendAt;
            log.info(
              "connection",
              `auto-redeploy: ${host}'s loader just came up — waiting ${Math.max(0, Math.round((settle.sendAt - Date.now()) / 1000))}s for the console to finish booting before sending the helper`,
            );
          }
          noteRedeployWhy(host, { kind: "settling", sendAt: settle.sendAt });
          return;
        }
        // ── Never into an open game ─────────────────────────────────────
        //
        // Asked here as well as by the engine's gate, so that neither the bring-up's payloads go
        // nor the loader is checked every 15 s for as long as somebody plays. Not a try: it
        // counts for neither the brake nor the engine's hourly limit, and the next tick asks again.
        const said = await ddpStatus(hostOf(host) || host).catch(() => null);
        if (cancelled) return;
        if (gameOpen(said)) {
          if (useRedeployStatusStore.getState().byHost[key]?.kind !== "game-open") {
            log.info(
              "connection",
              `auto-redeploy: ${host} says a game or app is open (${said?.running_app_titleid}) — the helper is sent once it is closed`,
            );
          }
          noteRedeployWhy(host, { kind: "game-open" });
          return;
        }
        noteRedeployWhy(host, { kind: "sending" });
        let delivered: boolean;
        if (action === "bring-up") {
          // "Bring up automatically" (#479): the same chain as Connection → Bring up PS5
          // (bring-up playlist, then the shared helper send, which opens pairing when the
          // console asks for it). The auto-loader is left to the down→up edge, which checks
          // its payloads are not loaded already. A bring-up the user started is left alone.
          const bringUp = useBringUpStore.getState();
          if (bringUpStatusFor(bringUp, host).kind === "running") return;
          log.info(
            "connection",
            `auto bring-up: ${host}'s loader is up and its helper is not running — bringing it up`,
          );
          await bringUp.run(host, trRef.current, { autoLoader: false, unattended: true });
          // Payloads may have reached the loader even when it failed: count every attempt
          // against the brake below.
          delivered = true;
        } else {
          // ensurePayloadCurrent(force=true) probes, then sends + polls up to
          // ~30s. While the PS5 is in rest mode the probe/send fails fast; once
          // awake it lands and boots. Either way it never throws.
          log.info(
            "connection",
            `auto-redeploy: attempting helper restore on ${host}`,
          );
          const result = await ensurePayloadCurrent(host, () => cancelled, true);
          // "pushed"/"stale-ok" mean an ELF reached the loader; "sent-failed" a send that broke
          // after the loader took it (the console may run it, or have crashed on it): all count.
          delivered = result === "pushed" || result === "stale-ok" || result === "sent-failed";
          if (result === "no-push") {
            // Why it held back, on the screen: the engine's limits, a busy console, a stale build.
            const why = redeployWhyFromOutcome(lastEnsureOutcome(host));
            if (why) {
              noteRedeployWhy(host, why);
              return;
            }
          }
        }
        // If a console takes MAX_REDEPLOYS_WITHOUT_RECOVERY deliveries and still
        // reads down, pushing more cannot help — it only keeps killing
        // whatever helper manages to start. Stop and say so, loudly enough
        // to find in a bug report. Resets the moment the console reports up.
        noteRedeployWhy(host, null);
        if (delivered) {
          const n = (redeployBook.deliveredRef.current[key] ?? 0) + 1;
          redeployBook.deliveredRef.current[key] = n;
          redeployBook.lastDeliveredRef.current[key] = Date.now();
          if (n >= MAX_REDEPLOYS_WITHOUT_RECOVERY) {
            log.error(
              "connection",
              `auto-redeploy: gave up on ${host} after ${n} delivered helpers with no recovery — ` +
                `the console is not coming back on its own. Check it (power, rest mode, network), ` +
                `then use Connection → Send. One more try in ${Math.round(REDEPLOY_GAVE_UP_RETRY_MS / 60_000)} minutes.`,
            );
          }
        }
      } finally {
        redeployBook.inFlightRef.current[key] = false;
      }
    };

    const tick = () => {
      if (cancelled) return;
      const { runtimeByHost } = useConnectionStore.getState();
      const roster = useRosterStore.getState();
      const defaults = defaultConsoleSettings();
      for (const p of roster.profiles) {
        const h = (p.host ?? "").trim();
        if (!h) continue;
        const key = hostOf(h) || h;
        // All four guards live in the predicate so they can be pinned by a
        // test (see lib/autoRedeploy.ts): never while a transfer is live,
        // never on a console whose state we never learned, never past the
        // brake, and re-arm on any "up". The transfer guard in particular is
        // load-bearing — a saturating upload once made the mgmt poll time
        // out, the helper was declared "down", the redeploy landed and killed
        // the transfer mid-flight, and the whole thing repeated: 33 redeploys,
        // 23 helper shutdowns, 132 GB re-sent for a 20 GB archive.
        // Switched off: the next time it answers it has booted again (not woken from rest).
        // Two ticks in a row, so one dropped probe on a busy network is not a reboot.
        const power = runtimeByHost[key]?.power;
        let unreachableTicks = 0;
        if (power === "unreachable") {
          unreachableTicks = (redeployBook.unreachableTicksRef.current[key] ?? 0) + 1;
          redeployBook.unreachableTicksRef.current[key] = unreachableTicks;
          if (unreachableTicks >= 2) delete redeployBook.upThisBootRef.current[key];
        } else {
          delete redeployBook.unreachableTicksRef.current[key];
        }
        // Rest mode or off: the brake starts over, so a console that took three helpers and
        // then was put to sleep or restarted gets its helper back by itself afterwards.
        if (redeployBrakeResets({ power, unreachableTicks }) && (redeployBook.deliveredRef.current[key] ?? 0) > 0) {
          redeployBook.deliveredRef.current[key] = 0;
          delete redeployBook.lastDeliveredRef.current[key];
          log.info("connection", `auto-redeploy: ${h} went to rest mode or was off — the brake starts over`);
        }
        const delivered = redeployBook.deliveredRef.current[key] ?? 0;
        const lastDelivered = redeployBook.lastDeliveredRef.current[key];
        const status = runtimeByHost[key]?.payloadStatus;
        const busy = transferScreenBusy(h);
        // The user stopped this helper (Connection → Stop helper): it stays off (#471).
        const stopped = isHelperStopped(h);
        const decision = autoRedeployDecision({
          status,
          busy,
          delivered,
          stopped,
          power,
          lastDeliveredAgoMs: lastDelivered === undefined ? null : Date.now() - lastDelivered,
        });
        if (decision === "hold") {
          // What the "Helper isn't running" screen says about it (rest mode and "stopped by you"
          // have their own screens).
          noteRedeployWhy(
            h,
            status !== "down" || stopped || power === "rest"
              ? null
              : busy
                ? { kind: "busy" }
                : delivered >= MAX_REDEPLOYS_WITHOUT_RECOVERY
                  ? { kind: "gave-up", retryAt: (lastDelivered ?? Date.now()) + REDEPLOY_GAVE_UP_RETRY_MS }
                  : null,
          );
        }
        if (decision === "rearm") {
          noteRedeployWhy(h, null);
          redeployBook.upThisBootRef.current[key] = true;
          redeployBook.liveHoldsRef.current[key] = 0;
          noteHelperUp(h);
          if ((redeployBook.deliveredRef.current[key] ?? 0) > 0) {
            redeployBook.deliveredRef.current[key] = 0;
            log.info("connection", `auto-redeploy: ${h} is back up — re-armed`);
          }
        } else if (decision === "redeploy") {
          // This console by its own settings (Settings › This PS5), not the selected one's.
          const action = redeployActionForProfile(p, defaults, redeployBook.upThisBootRef.current[key] === true);
          if (action !== "none") void tryRedeploy(h, action);
          else noteRedeployWhy(h, { kind: "setting-off" });
        }
      }
    };
    // Stagger the first tick off the poller so the redeploy check reads the
    // poller's freshest DOWN verdict (poller runs at t=0 and every 10s; we
    // run at t=15s and every 15s — interleaved rather than aligned).
    const firstId = window.setTimeout(tick, 15_000);
    const id = window.setInterval(tick, 15_000);
    // Browser online event: when the network comes back (WiFi reconnects,
    // laptop wakes from sleep and NIC reassociates), skip the wait and try
    // a redeploy right now for any console we'd been trying to reach. This
    // is the "I switched networks and had to re-run the app" complaint —
    // now it recovers within ~one connect timeout instead of up to 15s.
    const onOnline = () => {
      if (cancelled) return;
      log.info("connection", "network online event — immediate redeploy sweep");
      tick();
    };
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      window.clearTimeout(firstId);
      window.clearInterval(id);
      window.removeEventListener("online", onOnline);
    };
  }, [visible]);
}

/** Replace an OLDER helper with this app's by itself, only while nothing can break
 *  (lib/helperAutoUpdate, state/helperAutoUpdate): the "I had to send the helper again after
 *  updating" complaint. Desktop and phone apps (they carry the helper), while the window shows,
 *  like the reconnect loop. One loop for every console tree. */
function useAutoUpdateOlderHelper() {
  const visible = useDocumentVisible();
  useEffect(() => {
    if (!visible || !isTauriEnv()) return;
    return startAutoUpdateLoop();
  }, [visible]);
}

/** Fire the TTL-gated update checks from mount on. The store debounces to
 *  one check per day and caches in sessionStorage, so this is safe to
 *  call unconditionally — subsequent tab switches hit cache. */
function useUpdateCheckOnMount() {
  const ensureChecked = useUpdateStore((s) => s.ensureChecked);
  useEffect(() => {
    // Defer past first paint so the app window renders before we
    // touch the network. The updater's endpoint is GitHub, so a slow
    // DNS would otherwise delay the initial UI by up to a few seconds.
    let stop: (() => void) | null = null;
    const id = window.setTimeout(() => {
      // The web UI updates with its engine: ask it once (Settings shows the answer).
      if (!isTauriEnv()) useWebUpdateStore.getState().load();
      stop = startUpdateChecks(ensureChecked);
    }, 1500);
    return () => {
      window.clearTimeout(id);
      stop?.();
    };
  }, [ensureChecked]);
}

/** Keep the PS5 awake by deferring its auto-standby timer
 *  (sceSystemServicePowerTick — resets the IDLE timer only; manual rest
 *  from the controller still works). Three policies (Settings → Upload):
 *
 *    "transfers" (default) — tick every console with a running upload, install or copy,
 *      every few minutes. The PS5's shortest auto-standby setting
 *      (~20 min) would otherwise drop a long upload into rest mode
 *      mid-transfer — the `spool_apply_failed` failure.
 *    "always" — additionally tick EVERY console whose helper is up, for
 *      as long as the app is open. The console never auto-rests while
 *      you're working with it.
 *    "off" — never tick.
 *
 *  Each tick is one tiny mgmt frame; failures (helper momentarily down
 *  during auto-resume) are ignored. The 2-minute cadence gives ten
 *  chances per shortest-rest-window, so a couple of dropped frames
 *  can't let the console slip away.
 */
const KEEP_PS5_AWAKE_TICK_MS = 2 * 60 * 1000;
/** The agents were asked this launch: once for the app, not once per console's copy of the shell. */
let agentsChecked = false;

/** The notice about a Files upload that was cut off has been given (or there was none to give). */
let interruptedUploadTold = false;

/** Tells the user when an agent they added still has the engine's old address, for the launch where
 *  the engine moved. Agents' CLIs start only then, not on every launch. */
function useAgentMcpStaleNotice() {
  const tr = useTr();
  const navigate = useNavigate();
  const engineUp = useConnectionStore((s) => s.engineStatus === "up");
  useEffect(() => {
    if (!engineUp || agentsChecked) return;
    if (!isTauriEnv() || isMobile()) return;
    agentsChecked = true;
    void (async () => {
      const engineUrl = await invoke<string>("engine_url_get");
      if (!agentsMayBeStale(mcpUrl(engineUrl))) return;
      const statuses = await invoke<AgentStatus[]>("agent_mcp_status");
      rememberAgentUrls(statuses);
      if (staleAgents(statuses).length === 0) return;
      useToastStore.getState().push({
        message: tr(
          "mcp_stale_toast",
          undefined,
          "An agent still has the engine's old address, so it can't connect. Update it in MCP & API.",
        ),
        tone: "warn",
        duration: 15000,
        action: {
          label: tr("mcp_stale_open", undefined, "Open"),
          onClick: () => navigate("/mcp-api"),
        },
      });
    })().catch(() => {
      // Only a reminder: the page still shows where each agent stands.
    });
  }, [engineUp, navigate, tr]);
}

function useKeepPs5Awake() {
  // Each console has its own mode (Settings › This PS5): the tick runs when any console wants it,
  // and each tick resets only the consoles whose own mode asks for it.
  const profiles = useRosterStore((s) => s.profiles);
  const defaultMode = useUploadSettingsStore((s) => s.keepPs5AwakeMode);
  const { anyOn, anyAlways } = keepAwakeModesInUse(profiles, {
    ...defaultConsoleSettings(),
    keep_awake_mode: defaultMode,
  });
  const queueRunning = useUploadQueueStore((s) => s.running);
  // Plain loop instead of Object.values().some(): this selector runs on
  // EVERY transfer-store write (multiple per second during an upload),
  // and allocating a fresh values array each time is avoidable GC churn
  // for what boils down to a boolean.
  const transferActive = useTransferStore((s) => {
    for (const h in s.phasesByHost) {
      const p = s.phasesByHost[h];
      if (p.kind === "starting" || p.kind === "running") return true;
    }
    return false;
  });
  // Installs and copies count as transfers too (they register tasks).
  const taskWork = useTaskStore((s) => anyAwakeWork(s.tasks));
  const active = anyAlways || (anyOn && (queueRunning || transferActive || taskWork));
  useEffect(() => {
    if (!active) return;
    const tickAll = () => {
      // Distinct hosts to keep awake: any console with a running queue item,
      // plus any console with a one-shot upload in flight. The single-shot set
      // is derived from the per-console phasesByHost (NOT the active tab) so an
      // upload on console A keeps A awake even after the user switches to tab B
      // — otherwise A could drop to rest mid-upload (the spool_apply_failed bug
      // this exists to prevent).
      const busy = new Set<string>();
      for (const [h, p] of Object.entries(
        useTransferStore.getState().phasesByHost,
      )) {
        if ((p.kind === "starting" || p.kind === "running") && h) {
          busy.add(hostOf(h));
        }
      }
      for (const it of useUploadQueueStore.getState().items) {
        if (it.status === "running") busy.add(hostOf(it.addr));
      }
      // Installs (stream, link, archive, upload) and console copies too, not only uploads.
      for (const h of awakeConsoles(useTaskStore.getState().tasks)) busy.add(hostOf(h));
      // Every console whose helper currently answers — read live at tick time (not effect deps)
      // so consoles joining/leaving are picked up on the next tick without restarting the
      // interval. Only those set to "Always while connected" are ticked for it.
      const up: string[] = [];
      for (const [h, rt] of Object.entries(
        useConnectionStore.getState().runtimeByHost,
      )) {
        if (rt.payloadStatus === "up" && h && h !== "_") up.push(h);
      }
      const hosts = keepAwakeHosts(busy, up, (h) => consoleSettingFor(h, "keep_awake_mode"));
      const runtimes = useConnectionStore.getState().runtimeByHost;
      for (const h of keepAwakeTargets(hosts, runtimes)) {
        void powerTick(mgmtAddr(h)).catch(() => {
          // best-effort — payload may be momentarily down during recovery
        });
      }
    };
    tickAll(); // reset the timer immediately when the policy activates
    const id = window.setInterval(tickAll, KEEP_PS5_AWAKE_TICK_MS);
    return () => window.clearInterval(id);
  }, [active]);
}

/** The helper copy Payload Manager starts at boot (lib/helperAtBoot): judged or brought up to
 *  date once per helper connection, after the connection settles (a send that brought the
 *  helper up has recorded itself by then). */
function useHelperAtBootSync() {
  const host = useConnectionStore((s) => s.host);
  const up = useConnectionStore((s) => s.payloadStatus === "up");
  useEffect(() => {
    if (!host || !up) return;
    const t = window.setTimeout(() => {
      if (useConnectionStore.getState().payloadStatus !== "up") return;
      if (transferScreenBusy(host)) return;
      void syncHelperAtBootNow(host);
    }, 20_000);
    return () => window.clearTimeout(t);
  }, [host, up]);
}

/** A console this computer turned Minion off on stays off when it loses its settings
 *  (state/minionMemory), checked once per helper connection. */
function useKeepMinionOff() {
  const host = useConnectionStore((s) => s.host);
  const up = useConnectionStore((s) => s.payloadStatus === "up");
  useEffect(() => {
    if (host && up) void keepMinionOff(host);
  }, [host, up]);
}

/** App-wide drag-drop listener: a package, game image or folder dropped on a screen without
 *  its own drop zone opens the package viewer, whose Install… / Convert… takes it to the screen
 *  that does that. A drop never starts anything by itself. Screens with their own drop zone
 *  (Install Package, Payloads, Upload, Convert) keep their drops. */
function usePkgAutoRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    if (!isTauriEnv()) return; // browser-only dev/test contexts skip Tauri APIs
    if (isMobile()) return; // no drag-and-drop on a phone — skip the bridge round-trip
    // A dropped file is a path on this device; a remote engine can't open it.
    if (!engineIsOnThisDevice()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    const p = getCurrentWebview().onDragDropEvent((e) => {
      if (cancelled) return;
      if (e.payload.type !== "drop") return;
      // A stream playing on the Play screen takes its own drops (install on that console).
      if (location.pathname === "/play" && useRemotePlayStore.getState().stream) return;
      // The first viewable thing ANYWHERE in the drop, not just paths[0]: a mixed drop like
      // [game.elf, patch.pkg] still finds the package.
      // A copy Files made for a drag out, dropped back on the window, opens nothing.
      const target = dropTarget(
        (e.payload.paths ?? []).filter((p) => !isDragOutCopy(p)),
        location.pathname,
      );
      if (!target) return;
      const viewer = usePackageViewer.getState();
      viewer.open(target.path, [
        target.kind === "package"
          ? {
              label: trStatic("drop_install", "Install…"),
              primary: true,
              onClick: () => {
                viewer.close();
                navigate("/send", { state: { droppedPath: target.path } });
              },
            }
          : {
              label: trStatic("drop_convert", "Convert…"),
              primary: true,
              onClick: () => {
                viewer.close();
                navigate("/workshop", { state: { source: target.path } });
              },
            },
      ]);
    });
    p.then((fn) => {
      // (2.11.0) Use safeUnlisten — was bare try/catch inline. Upload
      // and InstallPackage already standardised on safeUnlisten;
      // AppShell was the lone holdout, and the global unhandled-
      // rejection handler we added in 2.7.1 only catches the listener-
      // table-race rejection AFTER it fires. Using safeUnlisten on the
      // immediate-unlisten path here keeps every drag-drop site
      // identical and prevents the next regression of forgetting it.
      if (cancelled) safeUnlisten(fn);
      else unlisten = fn;
    }).catch(() => {
      /* subscribe-time rejection: nothing to clean */
    });
    return () => {
      cancelled = true;
      if (unlisten) safeUnlisten(unlisten);
    };
  }, [navigate, location.pathname]);
}

/** Save the current screen so the app reopens there (see lib/lastRoute —
 *  the landing redirect does the reopening). Debounced so back/forward
 *  chains don't write per click. */
const ANDROID_STORAGE_PROMPT_DISMISSED_KEY =
  "ps5upload.android_storage_prompt.dismissed.v1";

function useRoutePersistence() {
  const location = useLocation();

  // Includes a workspace tab encoded in the query string (for example
  // /games?tab=files): restoring only the pathname made every workspace
  // reopen its default view and discarded the user's place.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const id = window.setTimeout(() => {
      try {
        saveLastRoute(location.pathname, location.search);
      } catch {
        // best-effort
      }
    }, 500);
    return () => window.clearTimeout(id);
  }, [location.pathname, location.search]);
}

function AndroidStorageAccessBanner() {
  const tr = useTr();
  const [visible, setVisible] = useState(false);
  const [checking, setChecking] = useState(false);
  // No settings page opened (some TV boxes have none for file access).
  const [noPage, setNoPage] = useState(false);

  const markDismissed = () => {
    try {
      safeSetItem(ANDROID_STORAGE_PROMPT_DISMISSED_KEY, "1");
    } catch {
      // localStorage can be blocked; still dismiss for this session.
    }
    setVisible(false);
  };

  const checkAccess = async () => {
    if (!isAndroid()) return;
    setChecking(true);
    try {
      const granted = await localFs.accessGranted();
      setVisible(!granted);
    } catch {
      setVisible(false);
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (!isAndroid()) return;
    try {
      if (safeGetItem(ANDROID_STORAGE_PROMPT_DISMISSED_KEY) === "1") {
        return;
      }
    } catch {
      // localStorage can be blocked; still run the permission check.
    }
    void checkAccess();
  }, []);

  useEffect(() => {
    if (!visible || !isAndroid()) return;
    const onFocus = () => void checkAccess();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [visible]);

  if (!visible) return null;

  return (
    <div className="mx-3 mt-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-warn)_35%,transparent)] bg-[var(--color-warn-soft)] px-4 py-2.5 backdrop-blur-xl md:mx-5 text-[var(--color-text)]">
      {/* Stack on phones (text block over buttons); single row on sm+. The
          old single-row layout squished the text into a narrow column on a
          phone because the button group is shrink-0. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Lock
            size={18}
            className="mt-0.5 shrink-0 text-[var(--color-warn)]"
          />
          <div className="min-w-0">
            <p className="text-sm font-medium">
              {tr(
                "android_storage_prompt_title",
                undefined,
                "Allow file access for Android uploads",
              )}
            </p>
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "android_storage_prompt_body",
                undefined,
                "Grant All files access so PS5Upload can upload game folders, .zip dumps, and .pkg files from your phone.",
              )}
            </p>
            {noPage && (
              <p className="mt-1 text-xs text-[var(--color-warn)]">
                {tr(
                  "android_storage_no_settings",
                  undefined,
                  "This device has no settings page for file access. Uploading from it may not work; everything else does.",
                )}
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
          <Button
            variant="primary"
            size="sm"
            onClick={() =>
              void localFs
                .requestAccess()
                .then(() => setNoPage(false))
                .catch(() => setNoPage(true))
                .finally(() => {
                  window.setTimeout(() => void checkAccess(), 750);
                })
            }
          >
            {storageAccessUsesPrompt()
              ? tr("picker_allow", undefined, "Allow")
              : tr("picker_open_settings", undefined, "Open settings")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            loading={checking}
            leftIcon={<RefreshCw size={14} />}
            onClick={() => void checkAccess()}
          >
            {tr("picker_retry", undefined, "Retry")}
          </Button>
          <button
            type="button"
            aria-label={tr("dismiss", undefined, "Dismiss")}
            className="rounded p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
            onClick={markDismissed}
          >
            <X size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}

/** Android 17 blocks the app from the local network until the user allows it, and
 *  then nothing can reach the PS5. Not dismissable: without it the app cannot work. */
function AndroidLocalNetworkBanner() {
  const tr = useTr();
  const [blocked, setBlocked] = useState(() => localNetworkBlocked());

  useEffect(() => {
    const recheck = () => setBlocked(localNetworkBlocked());
    recheck();
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, []);

  // Android's prompt returns no event to the page; poll only while the banner is up.
  useEffect(() => {
    if (!blocked) return;
    const t = window.setInterval(() => setBlocked(localNetworkBlocked()), 2000);
    return () => window.clearInterval(t);
  }, [blocked]);

  if (!blocked) return null;

  return (
    <div
      role="alert"
      className="mx-3 mt-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-bad)_45%,transparent)] bg-[var(--color-bad-soft)] px-4 py-3 text-[var(--color-text)] backdrop-blur-xl md:mx-5"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <WifiOff size={20} className="mt-0.5 shrink-0 text-[var(--color-bad)]" />
          <div className="min-w-0">
            <p className="text-sm font-semibold">
              {tr(
                "android_local_network_title",
                undefined,
                "Allow PS5Upload on your local network",
              )}
            </p>
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "android_local_network_body",
                undefined,
                "Android blocks the app from reaching your PS5 until you allow it.",
              )}
            </p>
          </div>
        </div>
        <Button variant="primary" size="sm" onClick={() => requestLocalNetwork()}>
          {tr("android_local_network_allow", undefined, "Allow")}
        </Button>
      </div>
    </div>
  );
}

/** How long after the app opened an engine that has not answered yet is still "starting": longer
 *  than the shell's own 30 s readiness wait (engine.rs READINESS_TIMEOUT), so a slow first start
 *  (a fresh binary being scanned after an update) isn't shown as stopped while it still comes up. */
export const ENGINE_STARTUP_GRACE_MS = 35_000;
const appOpenedAt = Date.now();
export function engineStartupGrace(now = Date.now()): boolean {
  return now - appOpenedAt < ENGINE_STARTUP_GRACE_MS;
}

export default function AppShell() {
  const shellTr = useTr();
  const trRef = useRef(shellTr);
  useEffect(() => {
    trRef.current = shellTr;
  });
  useStatusPolling();
  useConsoleHandoff();
  useMeshSync();
  useTrayApply();
  useAutoRedeployDownHelpers();
  useAutoUpdateOlderHelper();
  useMovedConsoleWatch();
  useUpdateCheckOnMount();
  useAgentMcpStaleNotice();
  useKeepPs5Awake();
  useRoutePersistence();
  useWindowStatePersistence();
  usePkgAutoRoute();
  useKeepMinionOff();
  useHelperAtBootSync();
  // Schedule runner — fires while window open. Browser-side; for
  // true cron behaviour the user needs an external scheduler.
  useScheduleRunner(runScheduleAction);
  // Subscribe-once: wires the per-feature stores (transfer, FS bulk
  // op, FS download) into the cross-screen activity history. Safe to
  // call on every render because installActivityWiring is idempotent.
  useEffect(() => {
    installActivityWiring();
    // The host's background watcher: job names, page visibility, notification
    // texts, and its wake-ups for the queue (#457). Idempotent; no-op in a browser.
    installBgWork();
    installAndroidWidget();
    // Subscribe-once: wires the same per-feature stores into the
    // unified Task store (v5 §10). Idempotent — safe to call repeatedly.
    installTaskWiring();
    // Migrate single-host users into the multi-PS5 roster on first
    // start. Idempotent — no-op when the roster is already populated.
    ensureRosterMigrated();
    // Settings › This PS5: the app-wide values copied into each console once, before the list
    // is shared (so a console's value set on another device wins over this copy).
    ensureConsoleSettingsMigrated();
    // The console list is kept in the engine too: every browser of the self-hosted web UI sees the
    // same consoles, and an app's list reaches /api/consoles.
    const stopRosterShare = startRosterShare();
    // Copies staged from this browser go when the upload they were for has.
    const stopStagedRelease = isTauriEnv() ? () => {} : startStagedRelease();
    // The web UI left open across an engine update (a Home Screen window lives for days).
    const stopStaleWatch = isTauriEnv() ? () => {} : startWebUiStaleWatch(reloadWouldInterrupt);
    // ...and the settings (lib/sharedPrefs, /api/settings). The sidebar follows a change made
    // elsewhere at once; every store re-reads the rest.
    const stopSharedPrefs = startSharedPrefs(
      () => useNavSidebarStore.setState(navListsFromStorage()),
      undefined,
      isTauriEnv(),
    );
    // 8.0.0: every device that uses a console shares the console list and set-up through it.
    // A change from another device applies at once (lib/liveSettings): no reload prompt.
    const stopMeshShare = startMeshShare(() => useNavSidebarStore.setState(navListsFromStorage()));
    // Automatic save backups are run by the engine; it backs up the consoles in this list.
    const stopSaveBackupSync = startSaveBackupSync();
    // A notice when the engine finds or applies payload updates (lib/payloadUpdateNotices).
    const stopPayloadUpdateNotices = startPayloadUpdateNotices();
    // Subscribe-once: cross-store accumulator that credits running
    // titles with elapsed wall-clock between updates. Idempotent.
    installPlayTimeAccumulator();
    // One app-wide poll for "is a game running", so the Games badge works
    // from any screen — not just the two that used to keep the store fed.
    // Backs off while a screen-level loop is publishing. Idempotent.
    installRunningWatch();
    // Notification auto-prune: run once at mount + every 6 hours.
    // Keeps the inbox from accumulating year-old "upload finished"
    // entries that nobody will ever revisit.
    runNotificationAutoPrune();
    const pruneTimer = window.setInterval(
      runNotificationAutoPrune,
      6 * 3600 * 1000,
    );
    return () => {
      window.clearInterval(pruneTimer);
      stopRosterShare();
      stopStagedRelease();
      stopStaleWatch();
      stopSharedPrefs();
      stopMeshShare();
      stopSaveBackupSync();
      stopPayloadUpdateNotices();
    };
  }, []);
  // Window title follows the active console so the macOS Dock / app
  // switcher / Windows taskbar answer "which PS5 am I looking at?"
  // without bringing the window forward. Single-console users keep the
  // plain product name. document.title works in every Tauri webview
  // (and is a no-op-safe write on Android).
  const activeProfile = useActiveProfile();
  const multiConsoleTitle = useRosterStore((s) => s.profiles.length > 1);
  useEffect(() => {
    try {
      document.title =
        multiConsoleTitle && activeProfile
          ? `PS5Upload — ${activeProfile.name}`
          : "PS5Upload";
    } catch {
      // non-DOM test environments
    }
  }, [activeProfile, multiConsoleTitle]);

  // Request OS notification permission once at startup (unless the user
  // disabled the mirror), so the macOS prompt / Android 13+
  // POST_NOTIFICATIONS dialog appears up front rather than mid-transfer.
  useEffect(() => {
    if (useNotificationsStore.getState().osNotifyEnabled) {
      void ensureOsNotificationPermission();
    }
  }, []);

  // TV mode's own screens (#976): only the screen, no navigation around it (layout/TvModeFrame).
  const tvFrame = useTvFrame();
  const hasConsole = useRosterStore((s) => s.profiles.length > 0);
  const severalConsoles = useRosterStore((s) => s.profiles.length > 1);

  return (
    // No fill: the atmosphere is painted on <html> (index.css) and the shell
    // floats on it.
    <div className="flex h-full flex-col text-[var(--color-text)]" data-tv-frame={tvFrame ? "" : undefined}>
      {/* v5 global a11y infrastructure — mounted once at shell root. */}
      <SkipNav />
      <LiveRegion />
      {/* Global in-app file/folder picker (Android real-path browser).
          Mounted once; screens drive it via pickLocalPath(). */}
      <LocalPathPicker />
      <GlobalPackageViewer />
      {/* "Send to PS5": a link or file shared to the app, or a .pkg opened with it. */}
      <IncomingShareSheet />
      <OpenLinks />
      {/* The app's own captures, large (desktop app only; opened from the status bar
          and the Bug report). */}
      {isTauriEnv() && <CaptureViewer />}
      {/* v5 mobile top bar — kept slim; primary nav is the bottom
          tab bar. Only renders below md. In the phone layout it is as short as its bell is
          comfortable to tap, and has no arrows (#936, NavigationControls). A screen that shows
          the bell in a header of its own takes this bar's place (`html[data-screen-bar]`,
          index.css). */}
      {!tvFrame && (
        <div
          data-top-bar=""
          className="h-top-bar flex shrink-0 items-center gap-2.5 pb-2 pt-[calc(var(--safe-top)_+_0.5rem)] phone:pb-0.5 phone:pt-[calc(var(--safe-top)_+_0.125rem)] md:hidden"
        >
          <NavigationControls />
          {/* The PS5 this app works with, and the way to another; the app's own name until there
              is one. */}
          {hasConsole ? (
            <ConsoleSwitcherBar />
          ) : (
            <>
              <AppLogo size={28} />
              {/* One word that never breaks (on a 320 px phone it wrapped its last letter onto a
                  second line). */}
              <span className="shrink-0 whitespace-nowrap text-base font-semibold tracking-[-0.02em]">PS5Upload</span>
            </>
          )}
          {/* The bell on a phone too: its panel is a full-width sheet there. */}
          <div className="ms-auto flex items-center gap-2">
            {/* The web UI saved to a phone's Home Screen has no browser bar, so no reload: this
                is it. The apps have theirs in More. */}
            {!isTauriEnv() && <ReloadButton />}
            <NotificationInbox align="right" placement="below" variant="orb" />
          </div>
        </div>
      )}
      {/* Clear of a column of system icons, as the page is (an iPhone Duo folded, #675). */}
      <div className="shell-safe-x shrink-0">
        <SessionBanner />
        {/* TV mode's home has Resume itself. */}
        {!tvFrame && <RemotePlayBanner />}
        <MovedConsoleBanner />
        <LinkDropBanner />
        <EngineDownBanner />
        <AndroidLocalNetworkBanner />
        <AndroidStorageAccessBanner />
        <TvModeReturnBar />
      </div>

      {/* Desktop: the sidebar runs to the window edge, the content beside it. */}
      <div className="shell-safe-x flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1">
          {/* Desktop defaults to labeled navigation again. Users who prefer the
              compact v5 rail can collapse it explicitly; that choice persists. */}
          {!tvFrame && <Sidebar />}

          <main
            id="main"
            tabIndex={-1}
            className="flex min-w-0 flex-1 flex-col overflow-hidden outline-none"
          >
            {/* A phone held sideways is short: less room over this row there. */}
            {/* On a phone held sideways, a screen with its own header (Files) takes this row's
                place (`html[data-screen-bar]`, index.css); the sidebar has the consoles. */}
            {!tvFrame && (
            <div
              data-top-row=""
              className="flex min-w-0 items-center gap-3 px-3 md:px-6 md:pt-[calc(var(--safe-top)_+_1rem)] phone:md:pt-[calc(var(--safe-top)_+_0.375rem)]"
            >
              {/* Browser-style history for a desktop app: route and workspace-tab
                  changes are first-class views, so users can retrace a workflow
                  without reopening More or rebuilding a search. */}
              <div className="hidden md:block">
                <NavigationControls />
              </div>
              {/* Files on a phone has a header in the top bar's place: the console switcher stays,
                  here (`.with-screen-bar`, index.css), when there is another to switch to. With one
                  PS5 the row would only take room from the files. */}
              {severalConsoles && (
                <div className="with-screen-bar min-w-0 flex-1 py-1">
                  <ConsoleSwitcherBar />
                </div>
              )}
              <div className="hidden flex-1 md:block" />
              <TopBarActions />
            </div>
            )}
            {/* One line, only when the person has to act: a failed update install, or a PS5
                that runs a newer helper than this app (lib/updateNotice). A routine update is a
                dot on Settings and a row there. Pinned above the scroll area. */}
            <UpdateBanner />
            {/* Opened again while an update from the last quit is still replacing the app. */}
            <UpdateFinishing />
            {/* The first launch of a new version: its release notes, once. */}
            <WhatsNewOnLaunch />
            {/* Vertical scroll only. overflow-x-hidden is a backstop: the
                index.css width safety net makes content fit, but this guarantees
                the page can never scroll sideways. Nested blocks that are meant
                to scroll horizontally (tables in overflow-x-auto, code) have
                their own scroll context and are unaffected. */}
            {/* `key={pathname}` re-runs the entrance animation on navigation.
                Route changes already swap the rendered screen component, so
                re-creating this wrapper adds no extra remount cost — and it
                guarantees scroll position resets per screen. Same-path query
                changes (e.g. /payloads?tab=send) keep the node, so tab
                switches inside a screen don't re-animate. */}
            <KeptScreens pathname={location.pathname} className="tab-room anim-screen flex-1 overflow-y-auto overflow-x-hidden pb-[var(--float-bottom)] [overscroll-behavior:contain]" />
          </main>
        </div>
      </div>
      {!tvFrame && <ActivityBar />}
      {!tvFrame && <StatusBar />}
      <CommandPalette />
      <ShortcutsOverlay />
      {/* v5 mobile bottom nav — labels stay visible and More is a full route. */}
      {!tvFrame && <TabBottomNav />}
      {/* v5 Toaster — critical-toast overlay. Mounted last so it
          sits above all other chrome in DOM order. */}
      <Toaster />
      {/* Play Rooms: "friends are playing, stop anyway?" for every engine call, and the window's close. */}
      <FriendsGuardHost />
      <HelperUpdatePromptHost />
      <SignInNeededHost />
      <WakePasscodeHost />
      <RemotePlayHost />
      <SelfPlayWatch />
      <PairingDialog />
      <InstallAskHost />
    </div>
  );
}


/** A reload now would take something from the person: running work's progress, or a stream. */
function reloadWouldInterrupt(): boolean {
  return (
    useTaskStore.getState().tasks.some((t) => t.status === "running") ||
    useRemotePlayStore.getState().stream != null
  );
}

/** Reload the app, as a round top-bar button (the desktop row, and a phone's bar in the web UI). */
function ReloadButton() {
  const tr = useTr();
  const { confirm: confirmReload, dialog: reloadDialog } = useConfirm();
  // A reload restarts the app (lib/preventAccidentalReload.ts): the progress of running work
  // disappears and a Remote Play stream or Play Together session ends. Ask only when it would.
  const reloadPage = async () => {
    if (reloadWouldInterrupt()) {
      const ok = await confirmReload({
        title: tr("topbar_reload_confirm_title", undefined, "Reload while work is running?"),
        message: tr(
          "topbar_reload_confirm_body",
          undefined,
          "Reloading restarts the app window. A Remote Play stream or Play Room ends, and running tasks disappear from this window until the app finds them again.",
        ),
        confirmLabel: tr("topbar_reload_page", undefined, "Reload page"),
        destructive: true,
      });
      if (!ok) return;
    }
    window.location.reload();
  };
  return (
    <>
      <button
        type="button"
        onClick={() => void reloadPage()}
        aria-label={tr("topbar_reload_page", undefined, "Reload page")}
        title={tr("topbar_reload_page", undefined, "Reload page")}
        className="icon-orb-button"
        data-testid="reload-page"
      >
        <RotateCw size={18} aria-hidden />
      </button>
      {reloadDialog}
    </>
  );
}

/** The right end of the desktop top bar: search (the command palette),
 *  notifications and the theme switch, as white round buttons. */
function TopBarActions() {
  const tr = useTr();
  const theme = useThemeStore((s) => s.theme);
  const toggleTheme = useThemeStore((s) => s.toggleTheme);
  const searchLabel = tr("topbar_search_label", undefined, "Search screens and commands");
  // With several consoles the tab strip shares this row. Between 1024 and
  // 1280 the full search field left it room for less than one tab (the pill
  // on show was cut mid-name), so there the field is the round button it
  // already is on narrower windows. A single console has no strip: keep it.
  const sharesRow = useRosterStore((s) => s.profiles.length > 1);
  const fold = sharesRow
    ? { box: "max-xl:w-11 max-xl:justify-center max-xl:px-0", text: "max-xl:hidden" }
    : { box: "max-lg:w-11 max-lg:justify-center max-lg:px-0", text: "max-lg:hidden" };
  return (
    <div className="hidden shrink-0 items-center gap-2.5 md:flex">
      <button
        type="button"
        onClick={openCommandPalette}
        aria-label={searchLabel}
        title={searchLabel}
        aria-keyshortcuts="Control+K Meta+K"
        className={`flex h-11 w-60 items-center gap-2.5 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-4 text-sm text-[var(--color-muted)] shadow-[var(--edge-highlight),var(--shadow-1)] transition-colors hover:bg-[var(--color-float)] ${fold.box}`}
      >
        <Search size={17} className="shrink-0 text-[var(--color-text)]" aria-hidden />
        <span className={`min-w-0 flex-1 truncate text-start ${fold.text}`}>
          {tr("topbar_search", undefined, "Search…")}
        </span>
        <kbd className={`rounded-full border border-[var(--color-border)] px-2 py-0.5 font-sans text-[0.625rem] ${fold.text}`}>
          {typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⌘K" : "Ctrl K"}
        </kbd>
      </button>
      <ReloadButton />
      <UpdateCheckButton variant="orb" />
      <NotificationInbox align="right" placement="below" variant="orb" />
      <button
        type="button"
        onClick={toggleTheme}
        aria-label={tr("switch_theme", { current: theme }, `Switch theme (current: ${theme})`)}
        title={tr("switch_theme", { current: theme }, `Switch theme (current: ${theme})`)}
        className="icon-orb-button"
      >
        {!isDarkTheme(theme) ? <Moon size={18} aria-hidden /> : <Sun size={18} aria-hidden />}
      </button>
    </div>
  );
}

/** How many screens stay alive behind the one on show. Enough for going back and forth in a
 *  workflow; bounded so a long session does not keep every screen it ever opened. */
const KEPT_SCREENS = 6;

/** The current screen, and the last few visited ones kept alive but hidden.
 *
 * A route change used to unmount the screen: anything typed, selected, opened or scrolled was
 * gone on return, and a screen-local operation lost its progress. Each visited screen now
 * stays mounted inside a hidden <Activity>, which keeps its state and DOM but tears its
 * effects down, so a hidden screen runs no timers and polls nothing: it costs the console no
 * traffic. Coming back re-runs its effects (lists refresh) with the state as it was left.
 *
 * Each screen has its own scroll container, so scroll position is per screen too. Only the
 * one on show carries `data-scroll-root` (see lib/useScrollLock).
 *
 * This covers switching screens. Switching console is covered one level up: App.tsx keeps a
 * whole tree of screens per console, and this component is inside each of them. */
function KeptScreens({ pathname, className }: { pathname: string; className: string }) {
  const outlet = useOutlet();
  const location = useLocation();
  const locationContext = useContext(UNSAFE_LocationContext);
  const behindAnotherConsole = useConnectionFrozen();
  // path -> the route element as first rendered for it. The element's props do not change
  // for a given route, so the first one keeps rendering the same component instance.
  // Each also keeps where it was left (its query too): a hidden screen still reads the router, so
  // it would otherwise see the next screen's URL, and a tabbed screen would fall back to its
  // first tab while hidden and come back rebuilt, scrolled to the top.
  const [kept, setKept] = useState<Array<{ path: string; node: ReactNode; location: Location }>>([]);
  useEffect(() => {
    setKept((prev) => {
      const found = prev.find((k) => k.path === pathname);
      const here = found ? { ...found, location } : { path: pathname, node: outlet, location };
      // Most recent last; the oldest beyond the limit is let go.
      return [...prev.filter((k) => k.path !== pathname), here].slice(-KEPT_SCREENS);
    });
    // The outlet element is new on every render; only a change of screen or of its URL matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, location]);
  // The screen being opened is not in `kept` until the effect above has run.
  const screens = kept.some((k) => k.path === pathname)
    ? kept
    : [...kept, { path: pathname, node: outlet, location }];
  return (
    <>
      {[...screens]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map(({ path, node, location: leftAt }) => {
          const active = path === pathname;
          return (
            <Activity key={path} mode={active ? "visible" : "hidden"}>
              <div
                // Not in a console's tree that is itself hidden behind another console.
                {...(active && !behindAnotherConsole ? { "data-scroll-root": "" } : {})}
                data-screen={path}
                // Hidden screens are out of reach as well as out of sight: nothing in them
                // can take focus, be clicked, or be read out.
                inert={!active}
                aria-hidden={!active}
                className={className}
              >
                {/* The screen on show renders the live route element; a hidden one keeps
                    the element it was last shown with. Same component either way. */}
                {/* Always the same wrapper (a different element type would remount the screen);
                    a hidden screen reads the URL it was left at. */}
                <UNSAFE_LocationContext.Provider
                  value={
                    active
                      ? locationContext
                      : { ...locationContext, location: leftAt }
                  }
                >
                  {/* A screen that fails to render shows why in its own place; the
                      navigation and the other screens go on (the root boundary would take
                      the whole window). */}
                  <SectionErrorBoundary logName={`screen ${path}`} resetKey={leftAt.key}>
                    {active ? outlet : node}
                  </SectionErrorBoundary>
                </UNSAFE_LocationContext.Provider>
              </div>
            </Activity>
          );
        })}
    </>
  );
}
