import { MarkdownView } from "../../components/MarkdownView";
import { MinionDefaults } from "./MinionSettings";
import { GroupHeading, Section } from "./SettingsLayout";
import { Ps5SettingsTab } from "./Ps5Settings";
import { settingsTabOf } from "./settingsTabs";
import { useLocation, useSearchParams } from "react-router";
import { Tabs } from "../../components/Tabs";
import { useCallback, useEffect, useRef, useState } from "react";
import { writeClipboard } from "../../lib/clipboard";
import { EMPTY_CORPUS, deleteFakelibSet, loadFakelibCorpus, type FakelibCorpus } from "../../state/fakelibCorpus";
import { LibrarySourcePicker } from "../Backport/LibrarySourcePicker";
import {
  Settings as SettingsIcon,
  AppWindow,
  Gamepad2,
  Moon as SleepIcon,
  Upload as UploadIcon,
  FileJson,
  Download,
  Power,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Sun,
  Moon,
  MoonStar,
  Sunrise,
  Gauge,
  Trash2,
  ExternalLink,
  ALargeSmall,
  Type,
  Vibrate,
  Waves,
  RotateCcw,
  FileText,
} from "lucide-react";
import { useThemeStore, type Theme } from "../../state/theme";
import { useRosterStore } from "../../state/roster";
import { setSwitchMode, switchMode, type SwitchMode } from "../../lib/consoleRoutes";
import {
  useUiScaleStore,
  UI_SCALE_STEPS,
  uiScaleLabel,
} from "../../state/uiScale";

import {
  PageHeader,
  Spinner,
  Input,
  Select,
  Toggle,
  Callout,
} from "../../components";
import { SegmentedControl } from "../../components/SegmentedControl";
import {
  useAccessibilityStore,
  type MotionMode,
} from "../../state/accessibility";
import { isTauriEnv } from "../../lib/tauriEnv";
import { Button, ErrorCard } from "../../components";
import { invoke } from "../../lib/invokeLogged";
import { reloadWouldInterrupt } from "../../lib/reloadInterrupts";
import { formatBytes } from "../../lib/format";
import { clearIconMemoryCache } from "../../lib/iconMemoryCache";
import { useConfirm } from "../../components/ConfirmDialog";

import { useKeepAwakeStore } from "../../state/keepAwake";
import { NotificationSettingsPanel } from "../Notifications/NotificationSettings";
import { useLangStore, useTr, LANGUAGES } from "../../state/lang";
import { useUploadSettingsStore } from "../../state/uploadSettings";
import {
  useEngineStore,
  DEFAULT_ENGINE_URL,
  engineRunsElsewhere,
  engineUrlIsValid,
  isLoopbackUrl,
  normalizeEngineUrl,
  setLiveEngineUrl,
} from "../../state/engine";
import { shellErrorText } from "../../lib/shellError";
import { engineRestart, engineRunningWork } from "../../lib/engineDiagnosis";
import { restartQuestion } from "../../lib/engineRestartGuard";
import { useTaskStore } from "../../state/tasks";
import { useConnectionStore } from "../../state/connection";
import { useSaveSettingsStore, DEFAULT_SAVE_PATH } from "../../state/saveSettings";
import { useBetaFeaturesStore } from "../../state/betaFeatures";
import { hasBetaItems } from "../../layout/navItems";
import { userConfigPath, resetAllAppData } from "../../state/userConfig";
import { failedInstall, useUpdateStore, type UpdatePhase } from "../../state/update";
import { updateOpenLog, updateQuitForManualInstall } from "../../api/ps5";
import { useToastStore } from "../../state/toasts";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { releasePageUrl, UpdateToast } from "../../layout/UpdateToast";
import { WebUpdateToast } from "../../layout/WebUpdateToast";
import { isIOS, isMobile } from "../../lib/platform";
import { apkUpdaterAvailable, useApkUpdateStore } from "../../state/apkUpdate";
import { ApkProgress, ApkUpdateStatus } from "../../layout/ApkUpdateStatus";
import { useApkInstallGuard } from "../../layout/useApkInstallGuard";
import { settingsVisibility } from "./visibility";
import { SecureConnectionSection } from "./SecureConnection";
import type { LanguageCode } from "../../i18n";
// Static imports for stores already pulled into the main bundle by
// AppShell / Connection — the prior dynamic `import()` form here
// produced "dynamic import will not move module into another chunk"
// warnings at build because the modules were always loaded already.
// Keeping the imports static eliminates the warning + avoids the
// per-call promise overhead.
import { useScheduleStore } from "../../state/schedules";
import { formatDate } from "../../lib/formatDate";
import { applyBundle, backupBeforeChange, buildBundle } from "../../lib/settingsBackup";
import { SettingsBackups } from "./SettingsBackups";
import { AlertsSettings } from "./AlertsSettings";
import { AutomationsSettings } from "./AutomationsSettings";
import { HOME_ASSISTANT, HomeAssistantSettings } from "./HomeAssistantSettings";
import { scrollToAndStay } from "../../lib/scrollToAndStay";
import { UpdateSourceLine, UpdateSourceSetting, useUpdateMirrors } from "./UpdateSource";
import { TraySettings } from "./TraySettings";
import { PlayTogetherSettings } from "./PlayTogetherSettings";
import { TailscaleSettings } from "./TailscaleSettings";
import { TvModeSetting } from "./TvModeSetting";
import { LinuxGraphicsSettings } from "./LinuxGraphicsSettings";
import { linuxGraphicsPossible } from "../../lib/linuxGraphics";
import { trayPossible } from "../../state/tray";
import { GentleToggle } from "../FpkgConvert/GentleToggle";
import { useKeepSizesFresh } from "../../state/folderSizes";
import type { ArtworkCacheStats } from "../../api/generated/engine";
// useAuditLogStore + AuditEntry moved to screens/AuditLog/index.tsx
// (2.12.0 — promoted out of Settings junk drawer).

/** Accessibility settings panel (v5 §23).
 *
 *  Wires the existing `useAccessibilityStore` to UI primitives:
 *    - Motion (SegmentedControl: Auto / Full / Reduced / None)
 *    - High contrast (Toggle)
 *    - Dyslexia-friendly font (Toggle)
 *    - Haptic feedback (Toggle, mobile only)
 *
 *  The store already persists + applies `data-*` attributes to <html>
 *  on mount, so this panel just calls the setters. Text-size is already
 *  covered by the existing TextSizePicker in the General group. */
function AccessibilitySection() {
  const tr = useTr();
  const mobile = isMobile();

  const motion = useAccessibilityStore((s) => s.motion);
  const setMotion = useAccessibilityStore((s) => s.setMotion);
  const contrast = useAccessibilityStore((s) => s.contrast);
  const setContrast = useAccessibilityStore((s) => s.setContrast);
  const transparency = useAccessibilityStore((s) => s.transparency);
  const setTransparency = useAccessibilityStore((s) => s.setTransparency);
  const transparencyReduced = useAccessibilityStore((s) => s.resolvedTransparency() === "reduced");
  const dyslexia = useAccessibilityStore((s) => s.dyslexia);
  const setDyslexia = useAccessibilityStore((s) => s.setDyslexia);
  const hapticsEnabled = useAccessibilityStore((s) => s.hapticsEnabled);
  const setHapticsEnabled = useAccessibilityStore((s) => s.setHapticsEnabled);

  return (
    <Section
      title={tr("settings_section_a11y", undefined, "Accessibility")}
      full
    >
      <div className="grid gap-5">
        {/* Motion mode — Auto follows OS prefers-reduced-motion. */}
        <div className="grid gap-1.5">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Waves size={14} className="text-[var(--color-muted)]" />
            {tr("a11y_motion", undefined, "Motion")}
          </div>
          <SegmentedControl
            ariaLabel={tr(
              "a11y_motion_label",
              undefined,
              "Animation motion mode",
            )}
            segments={[
              { value: "auto", label: tr("a11y_motion_auto", undefined, "Auto") },
              { value: "full", label: tr("a11y_motion_full", undefined, "Full") },
              {
                value: "reduced",
                label: tr("a11y_motion_reduced", undefined, "Reduced"),
              },
              { value: "none", label: tr("a11y_motion_none", undefined, "None") },
            ]}
            value={motion}
            onChange={(v) => setMotion(v as MotionMode)}
          />
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "a11y_motion_hint_v2",
              undefined,
              "Auto follows your OS setting. Reduced turns off the screen-change animation and shortens pop-up animations; None turns off all animations and transitions.",
            )}
          </p>
        </div>

        <div className="border-t border-[var(--color-border)]" />

        {/* Frosted-glass blur: the GPU cost that #443 measured during uploads. */}
        <Toggle
          checked={transparencyReduced}
          onChange={(on) => setTransparency(on ? "reduced" : "full")}
          label={tr("a11y_transparency", undefined, "Reduce transparency")}
          hint={tr(
            "a11y_transparency_hint",
            undefined,
            transparency === "auto"
              ? "Turns off the frosted-glass blur behind panels. It is what keeps the graphics card busy while an upload redraws its progress. Following your OS setting until you change it here."
              : "Turns off the frosted-glass blur behind panels. It is what keeps the graphics card busy while an upload redraws its progress.",
          )}
        />

        {/* High contrast toggle. */}
        <Toggle
          checked={contrast === "high"}
          onChange={(on) => setContrast(on ? "high" : "normal")}
          label={tr("a11y_high_contrast", undefined, "High contrast")}
          hint={tr(
            "a11y_high_contrast_hint",
            undefined,
            "Strengthens semantic color contrast for text, borders, and focus rings.",
          )}
        />

        {/* Dyslexia-friendly font. */}
        <Toggle
          checked={dyslexia}
          onChange={setDyslexia}
          label={
            <span className="inline-flex items-center gap-1.5">
              <Type size={14} className="text-[var(--color-muted)]" />
              {tr("a11y_dyslexia", undefined, "Dyslexia-friendly font")}
            </span>
          }
          hint={tr(
            "a11y_dyslexia_hint_v2",
            undefined,
            "Uses Atkinson Hyperlegible or OpenDyslexic if one is installed on this device (neither comes with the app), with slightly wider letter and line spacing. Without either, only the spacing changes.",
          )}
        />

        {/* Haptics — mobile only. */}
        {mobile && (
          <>
            <div className="border-t border-[var(--color-border)]" />
            <Toggle
              checked={hapticsEnabled}
              onChange={setHapticsEnabled}
              label={
                <span className="inline-flex items-center gap-1.5">
                  <Vibrate size={14} className="text-[var(--color-muted)]" />
                  {tr("a11y_haptics", undefined, "Haptic feedback")}
                </span>
              }
              hint={tr(
                "a11y_haptics_hint",
                undefined,
                "Subtle vibration feedback on taps, toggles, and long-press actions.",
              )}
            />
          </>
        )}
      </div>
    </Section>
  );
}

/** Engine base URL field. Defaults to the bundled local sidecar; a power
 *  user can point it at a remote/self-hosted engine (e.g. the Docker
 *  image). Edits commit on blur so trailing-slash normalisation doesn't
 *  fight typing. */
function EngineUrlSection() {
  const tr = useTr();
  const engineUrl = useEngineStore((s) => s.engineUrl);
  const setEngineUrl = useEngineStore((s) => s.setEngineUrl);
  const runningAt = useEngineStore((s) => s.runningAt);
  const elsewhere = engineRunsElsewhere({ engineUrl, runningAt });
  const [draft, setDraft] = useState(engineUrl);
  const [invalid, setInvalid] = useState(false);

  return (
    <Section title={tr("settings_card_engine", undefined, "Engine")}>
      <Input
        label={tr("engine_url_label", undefined, "Engine URL")}
        type="text"
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          setInvalid(false);
        }}
        onBlur={() => {
          if (!engineUrlIsValid(draft)) {
            setInvalid(true);
            return;
          }
          setDraft(normalizeEngineUrl(draft));
          setEngineUrl(draft);
        }}
        error={
          invalid
            ? tr(
                "engine_url_invalid",
                undefined,
                "This is not an address the app can use. Example: http://192.168.1.10:19113",
              )
            : undefined
        }
        placeholder={DEFAULT_ENGINE_URL}
        spellCheck={false}
        hint={tr(
          "engine_url_hint",
          undefined,
          "Where the app reaches the ps5upload-engine. Leave as the default local sidecar, or point at a remote/self-hosted engine. Restart the app after switching between local and remote.",
        )}
        block={false}
        className="flex-1"
        rightSlot={
          engineUrl !== DEFAULT_ENGINE_URL ? (
            <button
              type="button"
              onClick={() => {
                setDraft(DEFAULT_ENGINE_URL);
                setInvalid(false);
                setEngineUrl(DEFAULT_ENGINE_URL);
              }}
              className="text-xs text-[var(--color-muted)] hover:text-[var(--color-text)] max-md:inline-flex max-md:min-h-11 max-md:items-center max-md:px-2"
            >
              {tr("engine_url_reset", undefined, "Reset")}
            </button>
          ) : null
        }
      />
      {elsewhere && (
        <p className="mt-2 text-xs text-[var(--color-warn)]" data-testid="engine-runs-elsewhere">
          {tr(
            "engine_url_runs_elsewhere",
            { running: runningAt ?? "", wanted: engineUrl },
            "This computer's engine is running at {running}. Restart the engine to move it to {wanted}.",
          )}
        </p>
      )}
      {isTauriEnv() && isLoopbackUrl(engineUrl) && <RestartEngineRow />}
    </Section>
  );
}

/** Stop and start this computer's engine, without restarting the app: picks up a rebuilt
 *  engine, or clears one that misbehaves. Asks first, since transfers it runs stop. */
/** Where switching to another PS5 lands (lib/consoleRoutes). Only with more than one. */
function ConsoleSwitchSetting() {
  const tr = useTr();
  const several = useRosterStore((s) => s.profiles.length > 1);
  const [mode, setMode] = useState<SwitchMode>(switchMode);
  if (!several) return null;
  const title = tr("settings_console_switch", undefined, "When I switch to another PS5");
  return (
    <Section title={title}>
      <Select
        value={mode}
        onChange={(e) => {
          const next = e.target.value as SwitchMode;
          setSwitchMode(next);
          setMode(next);
        }}
        options={[
          { value: "stay", label: tr("settings_console_switch_stay", undefined, "Stay on the same page") },
          { value: "last", label: tr("settings_console_switch_last", undefined, "Open the page I last used there") },
        ]}
        block={false}
        aria-label={title}
        data-testid="console-switch-mode"
      />
    </Section>
  );
}

function RestartEngineRow() {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const restart = async () => {
    // What the engine is running decides the question: work a restart would end is named
    // (#1002: a restart ended a conversion hours in), else the plain one.
    const question = restartQuestion(tr, await engineRunningWork(), useTaskStore.getState().tasks);
    const ok = await confirm(
      question ?? {
        title: tr("engine_restart_title", undefined, "Restart the engine?"),
        message: tr(
          "engine_restart_body",
          undefined,
          "The engine on this computer stops and starts again. Transfers it is running stop; uploads pick up where they left off.",
        ),
        confirmLabel: tr("engine_restart_go", undefined, "Restart engine"),
      },
    );
    if (!ok) return;
    setBusy(true);
    setNote(null);
    try {
      const url = await engineRestart("settings");
      setLiveEngineUrl(url);
      useConnectionStore.getState().setStatus({ engineStatus: "up", engineError: null });
      setNote({ ok: true, text: tr("engine_restart_done", undefined, "The engine restarted.") });
    } catch (e) {
      setNote({ ok: false, text: shellErrorText(e instanceof Error ? e.message : String(e), tr) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      {dialog}
      <Button size="sm" variant="secondary" loading={busy} onClick={() => void restart()}>
        <RotateCcw size={14} />
        {tr("engine_restart_go", undefined, "Restart engine")}
      </Button>
      {note && (
        <span className={`text-xs ${note.ok ? "text-[var(--color-good)]" : "text-[var(--color-bad)]"}`}>
          {note.text}
        </span>
      )}
    </div>
  );
}

/** The backport library corpus.
 *
 *  Sony system libraries, which we cannot ship, so the user builds this from
 *  games they own. The engine owns the location — there is no path to type and
 *  none to get wrong — so this shows what is there and offers the two ways to
 *  add more. Reachable at any time, not only when a backport needs it. */
function FakelibCorpusSection() {
  const tr = useTr();
  const [corpus, setCorpus] = useState<FakelibCorpus>(EMPTY_CORPUS);
  const refresh = useCallback(() => loadFakelibCorpus().then(setCorpus), []);
  useEffect(() => { void refresh(); }, [refresh]);
  const { confirm, dialog } = useConfirm();

  // A removed set is gone for good: getting it back means finding the game
  // or pack it came from again, so ask first.
  const remove = async (id: string, label: string) => {
    const ok = await confirm({
      title: tr("fakelibs_set_remove_confirm_title", undefined, "Remove this library set?"),
      message: tr(
        "fakelibs_set_remove_confirm_body",
        { label },
        `“${label}” is deleted from the library corpus. Games already backported keep their libraries, but backporting a game that needs this set will need it added again.`,
      ),
      confirmLabel: tr("fakelibs_set_remove_confirm_action", undefined, "Remove"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteFakelibSet(id);
    } catch (e) {
      // It said nothing before: the set just stayed in the list.
      useToastStore.getState().push({
        tone: "warn",
        message: tr(
          "fakelibs_set_remove_failed",
          { error: e instanceof Error ? e.message : String(e) },
          "Couldn't remove that library set: {error}",
        ),
      });
    }
    await refresh();
  };

  return (
    <Section title={tr("settings_card_fakelibs", undefined, "Backport libraries")} full>
      {corpus.error ? (
        <Callout tone="warn" title={tr("fakelibs_unavailable", undefined, "Library corpus unavailable")}>
          {corpus.error}
        </Callout>
      ) : null}
      <p className="text-sm">
        {corpus.summary.sets === 0
          ? tr("fakelibs_empty", undefined,
              "No libraries yet. Backporting needs replacement system libraries — Sony files ps5upload cannot include, so you supply them once from games you own.")
          : tr("fakelibs_summary", {
              sets: corpus.summary.sets,
              builds: corpus.summary.builds,
              mb: (corpus.summary.bytes / 1048576).toFixed(1),
            }, `${corpus.summary.sets} library sets, ${corpus.summary.builds} builds, ${(corpus.summary.bytes / 1048576).toFixed(1)} MB`)}
      </p>

      {corpus.sets.length > 0 ? (
        <ul className="max-h-56 divide-y divide-[var(--color-border)] overflow-auto rounded-[var(--radius-field)] border border-[var(--color-border)]">
          {corpus.sets.map((set) => (
            <li key={set.id} className="flex items-center gap-3 p-2 text-xs">
              <span className="flex-1 truncate">{set.label}</span>
              <span className="text-[var(--color-muted)]">
                {tr("fakelibs_set_libs", { count: set.libraries.length }, `${set.libraries.length} libs`)}
              </span>
              <button
                type="button"
                className="text-[var(--color-muted)] hover:text-[var(--color-bad)]"
                onClick={() => void remove(set.id, set.label)}
              >
                {tr("fakelibs_set_remove", undefined, "Remove")}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <LibrarySourcePicker addr="" consoleName="" scanTitles={[]} onChanged={() => void refresh()} />
      {corpus.root ? (
        <p className="text-xs text-[var(--color-muted)]">
          {tr("fakelibs_root", { path: corpus.root }, `Kept in ${corpus.root}`)}
        </p>
      ) : null}
      {dialog}
    </Section>
  );
}

/** Save-to-USB base path field. Where the Saves screen's "Save to USB
 *  storage" button writes backups on the PS5 itself (e.g. a USB stick
 *  plugged into the console) — full layout is `<path>/<title_id>/
 *  <timestamp>/<title_id>.zip`. Edits commit on blur, same as the
 *  Engine URL field. */
function SavePathSection() {
  const tr = useTr();
  const savePath = useSaveSettingsStore((s) => s.savePath);
  const setSavePath = useSaveSettingsStore((s) => s.setSavePath);
  const [draft, setDraft] = useState(savePath);

  return (
    <Section title={tr("settings_card_save_path", undefined, "Save backups")}>
      <Input
        label={tr("save_path_label", undefined, "USB save path")}
        type="text"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setSavePath(draft)}
        placeholder={DEFAULT_SAVE_PATH}
        spellCheck={false}
        hint={tr(
          "save_path_hint",
          undefined,
          "PS5-side base folder for \"Save to USB storage\" backups (e.g. a USB stick plugged into the console). Each backup lands at <path>/<title id>/<timestamp>/<title id>.zip.",
        )}
        block={false}
        className="flex-1"
        rightSlot={
          savePath !== DEFAULT_SAVE_PATH ? (
            <button
              type="button"
              onClick={() => {
                setDraft(DEFAULT_SAVE_PATH);
                setSavePath(DEFAULT_SAVE_PATH);
              }}
              className="text-xs text-[var(--color-muted)] hover:text-[var(--color-text)] max-md:inline-flex max-md:min-h-11 max-md:items-center max-md:px-2"
            >
              {tr("save_path_reset", undefined, "Reset")}
            </button>
          ) : null
        }
      />
    </Section>
  );
}

/**
 * Settings, in two tabs: App (this device, and choices that are the same for every console) and
 * This PS5 (the settings of the console picked in the tabs at the top).
 * `/settings#tailscale` opens App at this device's Tailscale; `/settings?tab=ps5&console=<id>`
 * opens This PS5 on that console (settingsTabs.ts).
 */
export default function SettingsScreen() {
  const tr = useTr();
  const [params, setParams] = useSearchParams();
  const tab = settingsTabOf(params);
  const requested = params.get("console");
  const consoleTaken = useCallback(() => setParams({ tab: "ps5" }, { replace: true }), [setParams]);
  return (
    <div className="app-page">
      <PageHeader
        icon={SettingsIcon}
        title={tr("settings", undefined, "Settings")}
        description={tr(
          "settings_description_v2",
          undefined,
          "App: this device and choices for every console. This PS5: one console's own settings.",
        )}
      />
      {/* An update waiting for this app, on both tabs: the quiet place for it (lib/updateNotice). */}
      {isTauriEnv() ? <UpdateToast /> : <WebUpdateToast />}
      <Tabs
        className="mb-4"
        variant="segmented"
        ariaLabel={tr("settings", undefined, "Settings")}
        value={tab}
        onChange={(id) =>
          setParams(
            id === "ps5" ? { tab: "ps5", ...(requested ? { console: requested } : {}) } : {},
            { replace: true },
          )
        }
        tabs={[
          { id: "app", label: tr("settings_tab_app", undefined, "App"), icon: AppWindow },
          { id: "ps5", label: tr("settings_tab_ps5", undefined, "This PS5"), icon: Gamepad2 },
        ]}
      />
      {tab === "ps5" ? (
        <Ps5SettingsTab
          requested={requested}
          onTaken={consoleTaken}
        />
      ) : (
        <AppSettingsTab />
      )}
    </div>
  );
}

/** Settings › App: this device's preferences and the choices that are the same for every console. */
function AppSettingsTab() {
  const { enabled, supported, lastError, setEnabled, syncFromBackend } =
    useKeepAwakeStore();
  const lang = useLangStore((s) => s.lang);
  const setLang = useLangStore((s) => s.setLang);
  const tr = useTr();
  const hasReminders = useScheduleStore((st) => st.schedules.length > 0);
  const {
    alwaysOverwrite,
    showTransferFiles,
    autoResume,
    queueAutoStart,
    systemFileRead,
    bandwidthCapMbps,
    verifyWrites,
    setAlwaysOverwrite,
    setShowTransferFiles,
    setAutoResume,
    setVerifyWrites,
    setQueueAutoStart,
    setBandwidthCapMbps,
    setSystemFileRead,
  } = useUploadSettingsStore();
  const betaFeatures = useBetaFeaturesStore((s) => s.enabled);
  const setBetaFeatures = useBetaFeaturesStore((s) => s.setEnabled);
  // UA-based, stable for the whole session — safe to read during render.
  const mobile = isMobile();
  const tauri = isTauriEnv();
  const show = settingsVisibility({ tauri, mobile });
  // Phones and the browser build keep the screen on; the desktop app keeps the computer awake.
  const screenOnly = mobile || !tauri;

  const [cfgPath, setCfgPath] = useState<string | null>(null);

  useEffect(() => {
    if (!show.keepDeviceAwake) return;
    syncFromBackend();
  }, [syncFromBackend, show.keepDeviceAwake]);

  useEffect(() => {
    if (!show.settingsFile) return;
    // Resolve the settings-mirror path so the Storage card can show the
    // user where their settings.json lives. One-shot per mount — the path
    // is stable once the OS tells us the home dir.
    userConfigPath()
      .then(setCfgPath)
      .catch(() => setCfgPath(null));
  }, [show.settingsFile]);

  return (
    <>
      {/* Two columns at md and above, and cards STRETCH to their row.
          This was three columns at xl with `items-start`, which is what made
          the page look ragged: every card shrank to its own content, so a
          rigid grid filled with wildly different heights left holes under the
          short ones, and eight `full` sections cutting across made it worse.
          Two columns keeps each card wide enough that the height spread is
          small, and stretching aligns the rows. The max-width stops the page
          sprawling edge-to-edge on a wide monitor, where 3 narrow columns of
          unrelated settings were hardest to scan. */}
      <div className="grid w-full gap-4 md:grid-cols-2" data-testid="settings-app">
        <GroupHeading>
          {tr("settings_group_general", undefined, "General")}
        </GroupHeading>

        {/* Minion on one console is in This PS5; what happens on consoles added later is here. */}
        <Section title={tr("cw_settings_app_name", undefined, "PS5Upload Minion")}>
          <MinionDefaults />
        </Section>

        <Section title={tr("language", undefined, "Language")}>
          <Select
            value={lang}
            onChange={(e) => setLang(e.target.value as LanguageCode)}
            options={LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
            block={false}
            className="flex-1"
            aria-label={tr("language", undefined, "Language")}
          />
        </Section>

        <Section
          title={tr("settings_section_appearance", undefined, "Appearance")}
        >
          <ThemePicker />
        </Section>

        <Section
          title={tr("settings_section_text_size", undefined, "Text size")}
        >
          <TextSizePicker />
        </Section>

        <ConsoleSwitchSetting />

        <Section title={tr("tv_mode", undefined, "TV mode")}>
          <TvModeSetting />
        </Section>

        {/* Mobile wording: the keep-awake store drives a screen wake
            lock on Android (state/keepAwake.ts), so the desktop
            "keep computer awake" copy is wrong there. `supported` is
            already accurate on Android — it reflects the WebView's
            wake-lock API, not the desktop inhibitor — so the
            "not supported" warning only shows when the wake lock is
            genuinely unavailable. */}
        {show.keepDeviceAwake && (
        <Section
          title={
            screenOnly
              ? tr("keep_awake_mobile", undefined, "Keep screen on")
              : tr("keep_awake", undefined, "Keep computer awake")
          }
        >
          <div>
            <Toggle
              checked={enabled}
              disabled={!supported}
              onChange={(checked) => setEnabled(checked)}
              label={
                <span className="inline-flex items-center gap-2 font-medium">
                  <SleepIcon size={14} />
                  {screenOnly
                    ? tr(
                        "keep_awake_on_mobile",
                        undefined,
                        "Keep the screen on while PS5Upload is in the foreground",
                      )
                    : tr(
                        "keep_awake_on",
                        undefined,
                        "Keep the computer awake while PS5Upload is open",
                      )}
                </span>
              }
              hint={
                screenOnly
                  ? tr(
                      "keep_awake_hint_mobile",
                      undefined,
                      "Stops the display from dimming and locking while the app is visible — useful during long uploads. Released automatically when you switch apps or turn the screen off.",
                    )
                  : tr(
                      "keep_awake_hint",
                      undefined,
                      "Uploads, downloads, and installs already keep the computer awake automatically. Turn this on to also block sleep while the app is open but idle.",
                    )
              }
            />
            {!supported && (
              <div className="mt-1 text-xs text-[var(--color-warn)]">
                {screenOnly
                  ? tr(
                      "keep_awake_unsupported_mobile",
                      undefined,
                      "Screen wake lock isn't available in this WebView.",
                    )
                  : tr(
                      "keep_awake_unsupported",
                      undefined,
                      "Not yet supported on this platform.",
                    )}
              </div>
            )}
            {lastError && supported && (
              <div className="mt-1 text-xs text-[var(--color-bad)]">
                {shellErrorText(lastError, tr)}
              </div>
            )}
          </div>
        </Section>
        )}

        {show.engineUrl && <EngineUrlSection />}
        {/* The browser web UI: the engine's HTTPS (a page over plain http from another device
            gets no controllers, microphone or video decoding). */}
        {!tauri && <SecureConnectionSection />}
        {show.engineBuiltIn && (
          <Section title={tr("settings_card_engine", undefined, "Engine")}>
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "engine_built_in_hint",
                undefined,
                "This app uses its built-in engine, and you can't change that here. To use a self-hosted engine, open its web UI in your phone's browser.",
              )}
            </p>
          </Section>
        )}

        <GroupHeading>
          {tr("settings_group_a11y", undefined, "Accessibility")}
        </GroupHeading>

        <AccessibilitySection />

        {/* What the engine and this device do for every console. Each console's own Play
            Together guests and Tailscale are in This PS5. */}
        <GroupHeading>
          {tr("settings_group_network", undefined, "Play Room and Tailscale")}
        </GroupHeading>

        <Section title={tr("pt_button", undefined, "Play Room")} full>
          <PlayTogetherSettings />
        </Section>

        <Section title={tr("tn_title_device", undefined, "Tailscale on this device")} full>
          <TailscaleSettings />
        </Section>

        <GroupHeading>
          {tr("settings_group_uploads", undefined, "Uploads")}
        </GroupHeading>

        {/* Both full width: three toggles beside a single number box stretched the Speed
            card to three times its content, an empty card as tall as the one beside it. */}
        <Section
          title={tr("settings_card_upload_behavior", undefined, "Behavior")}
          full
        >
          <div className="grid gap-3">
            <Toggle
              checked={alwaysOverwrite}
              onChange={(checked) => setAlwaysOverwrite(checked)}
              label={
                <span className="inline-flex items-center gap-2 font-medium">
                  <UploadIcon size={14} />
                  {tr(
                    "always_overwrite",
                    undefined,
                    "Always overwrite without asking",
                  )}
                </span>
              }
              hint={tr(
                "always_overwrite_hint_v3",
                undefined,
                "Skip the question when the destination of an upload already has files. Leave off to be asked each time: Resume, Replace, Another folder or Cancel.",
              )}
            />

            <Toggle
              checked={showTransferFiles}
              onChange={(checked) => setShowTransferFiles(checked)}
              label={tr(
                "show_file_list_v2",
                undefined,
                "Show the file list during uploads",
              )}
              hint={tr(
                "show_file_list_hint_v2",
                undefined,
                "List the files being uploaded beneath the progress bar. Turn off if the list feels noisy on folders with thousands of files — you'll still see overall progress, speed, and ETA.",
              )}
            />

            <Toggle
              checked={queueAutoStart}
              onChange={(checked) => setQueueAutoStart(checked)}
              label={tr(
                "queue_auto_start",
                undefined,
                "Start the queue when you add something",
              )}
              hint={tr(
                "queue_auto_start_hint",
                undefined,
                "On: Install, Upload now and Send start the console's whole queue, in order — not only what you just added. Off: they only add to the queue, and nothing runs until you press Start queue. On by default.",
              )}
            />

            <Toggle
              checked={autoResume}
              onChange={(checked) => setAutoResume(checked)}
              label={tr(
                "upload_auto_resume",
                undefined,
                "Auto-resume uploads after a failure",
              )}
              hint={
                tauri
                  ? tr(
                      "upload_auto_resume_hint",
                      undefined,
                      "If an upload drops mid-transfer — most often because the PS5 payload crashed — automatically re-send the payload and resume from where it left off, retrying a few times before giving up. Fatal problems like the PS5 running out of space still stop right away. On by default.",
                    )
                  : tr(
                      "upload_auto_resume_hint_browser",
                      undefined,
                      "If an upload drops mid-transfer, resume it from where it left off once the PS5's helper answers again, retrying a few times before giving up. This page cannot re-send the helper itself: if the PS5 restarted, send it again first. Fatal problems like the PS5 running out of space still stop right away. On by default.",
                    )
              }
            />

            <Toggle
              checked={verifyWrites}
              onChange={(checked) => setVerifyWrites(checked)}
              label={tr(
                "settings_verify_writes",
                undefined,
                "Check files on the PS5 after writing",
              )}
              hint={tr(
                "settings_verify_writes_hint",
                undefined,
                "After each large file is saved, the PS5 reads it back from its drive and checks it against what was sent. A file that doesn't match is sent again. Adds a little time at the end of very large files. Needs an up-to-date helper. On by default.",
              )}
            />
          </div>
        </Section>

        <Section title={tr("settings_card_upload_speed", undefined, "Speed")} full>
          <div className="grid gap-3">
            <BandwidthControl
              value={bandwidthCapMbps}
              onChange={setBandwidthCapMbps}
            />
          </div>
        </Section>

        <GroupHeading>{tr("workshop_title", undefined, "Workshop")}</GroupHeading>

        <Section title={tr("settings_card_workshop_share", undefined, "This computer")} full>
          <GentleToggle />
        </Section>

        <GroupHeading>
          {tr("settings_group_files_saves", undefined, "Files & saves")}
        </GroupHeading>

        <Section
          title={tr("settings_card_system_files", undefined, "System files")}
        >
          <Toggle
            checked={systemFileRead}
            onChange={(checked) => setSystemFileRead(checked)}
            label={tr(
              "upload_system_file_read",
              undefined,
              "Allow downloading system files (/system, /system_data)",
            )}
            hint={tr(
              "upload_system_file_read_hint",
              undefined,
              "Lets the FileSystem browser download files from read-only system partitions that are normally blocked (e.g. /system/common/lib, /system_data/priv). Read-only — never affects delete, move, or write. Off by default; turn on only if you know what you're doing.",
            )}
          />
        </Section>

        <FolderSizesSection />

        <SavePathSection />

        <GroupHeading>
          {tr("settings_group_fakelibs", undefined, "Backporting")}
        </GroupHeading>

        <FakelibCorpusSection />

        <GroupHeading>
          {tr("settings_section_notifications", undefined, "Notifications")}
        </GroupHeading>

        <Section title={tr("notifications", undefined, "Notifications")} full>
          <NotificationSettingsPanel />
        </Section>

        <Section title={tr("alerts_title", undefined, "Alerts on your phone")} full testId="settings-alerts">
          <AlertsSettings />
        </Section>

        {trayPossible() && (
          <>
            <GroupHeading>{tr("settings_group_window", undefined, "Window")}</GroupHeading>
            <Section title={tr("settings_card_tray", undefined, "System tray")} full>
              <TraySettings />
            </Section>
            {linuxGraphicsPossible() && (
              <Section title={tr("settings_card_linux_graphics", undefined, "Graphics")} full>
                <LinuxGraphicsSettings />
              </Section>
            )}
          </>
        )}

        <GroupHeading>
          {tr("settings_group_updates", undefined, "Updates")}
        </GroupHeading>

        {/* Updates takes the full row — the release-notes blob can
            be multiple paragraphs and deserves reading space. The web
            page has nothing to download: it updates with the engine
            that serves it. */}
        <Section title={tr("updates", undefined, "Updates")} full>
          <UpdatesAnchor />
          {show.appUpdates ? (
            <UpdatesPanel />
          ) : (
            <p className="text-sm text-[var(--color-muted)]">
              {tr(
                "settings_updates_browser_note",
                undefined,
                "This web page is served by the ps5upload engine and updates with it: pull the new Docker image (or update the engine on your server) and restart it.",
              )}
            </p>
          )}
        </Section>

        <GroupHeading>
          {tr("settings_group_data", undefined, "Data & reset")}
        </GroupHeading>

        {/* Storage is the long row — path text is wide, so it takes
            the whole grid width. */}
        {show.settingsFile && (
        <Section title={tr("storage", undefined, "Storage")} full>
          <div className="flex items-start gap-3 text-sm">
            <FileJson
              size={14}
              className="mt-0.5 shrink-0 text-[var(--color-muted)]"
            />
            <div className="min-w-0 flex-1">
              <div className="font-medium">
                {tr("settings_file", undefined, "Settings file")}
              </div>
              <div className="mt-0.5 text-xs text-[var(--color-muted)]">
                {tr(
                  "settings_file_hint_v2",
                  undefined,
                  "The main preferences (theme, language, engine, save path, upload defaults, accessibility, sidebar) are mirrored to this JSON file. You can edit it by hand; edits take effect the next time you launch the app. It does not hold everything: use Backup / restore to carry all your preferences.",
                )}
              </div>
              <div className="mt-2 truncate rounded-[var(--radius-field)] bg-[var(--color-surface)] px-2 py-1 font-mono text-xs">
                {cfgPath ?? tr("resolving", undefined, "resolving…")}
              </div>
            </div>
          </div>
        </Section>
        )}

        <Section
          title={tr("settings_section_backup", undefined, "Backup / restore")}
          full
        >
          <BackupRestorePanel />
        </Section>

        <Section
          title={tr(
            "settings_section_artwork_cache",
            undefined,
            "Cached artwork",
          )}
          full
        >
          <ArtworkCachePanel />
        </Section>

        <Section title={tr("settings_section_reset", undefined, "Reset")} full>
          <ResetPanel />
        </Section>

        <GroupHeading>
          {tr("settings_group_automation", undefined, "Automation")}
        </GroupHeading>

        <Section title={tr("auto_title", undefined, "Automations")} full testId="settings-automations">
          <AutomationsSettings />
        </Section>

        <Section title={HOME_ASSISTANT} full testId="settings-home-assistant">
          <HomeAssistantSettings />
        </Section>

        {/* The reminders from before automations: shown while there are any, so they can be removed. */}
        {hasReminders && (
          <Section
            title={tr(
              "settings_section_schedules",
              undefined,
              "In-app reminders",
            )}
            full
          >
            <SchedulesPanel />
          </Section>
        )}

        {/* Only while something is in beta: a switch that reveals nothing
            reads as broken. */}
        {hasBetaItems() && (
          <>
            <GroupHeading>
              {tr("settings_group_beta", undefined, "Beta features")}
            </GroupHeading>

            <Section title={tr("settings_card_beta", undefined, "Beta features")} full>
              <Toggle
                checked={betaFeatures}
                onChange={(on) => setBetaFeatures(on)}
                label={tr(
                  "beta_features_label",
                  undefined,
                  "Show features that are still being finished",
                )}
                hint={tr(
                  "beta_features_hint_v2",
                  undefined,
                  "Adds work-in-progress screens to the sidebar when there are any. These are usable but not yet reliable, and may change or be removed.",
                )}
              />
            </Section>
          </>
        )}
      </div>
    </>
  );
}

/** Scheduler UI. Add/remove daily reminders that fire while the app is
 *  open. Reminders only — "trigger this upload at 3am" would need queue
 *  plumbing, and keeping a console awake is Keep the PS5 awake's job. */
function SchedulesPanel() {
  const tr = useTr();
  // Subscribe directly via the hook — selecting `s.schedules` keeps
  // the panel in sync without the prior dynamic-import dance.
  const schedules = useScheduleStore((s) => s.schedules);
  const [labelDraft, setLabelDraft] = useState("");
  const [hhmmDraft, setHhmmDraft] = useState("03:00");

  function add() {
    if (!labelDraft.trim() || !/^\d\d:\d\d$/.test(hhmmDraft)) return;
    useScheduleStore.getState().add({
      enabled: true,
      kind: "daily",
      action: "notif",
      hhmm: hhmmDraft,
      label: labelDraft.trim(),
    });
    setLabelDraft("");
  }

  function toggle(id: string, enabled: boolean) {
    useScheduleStore.getState().update(id, { enabled });
  }

  function remove(id: string) {
    useScheduleStore.getState().remove(id);
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "schedules_caveat",
          undefined,
          "These are in-app reminders, not background automation. They fire only while ps5upload is open; closing the app stops them. For unattended overnight actions, use a trusted local system scheduler or keep the app open.",
        )}
      </p>
      {schedules.length > 0 && (
        <ul className="space-y-1">
          {schedules.map((s) => (
            <li
              key={s.id}
              className="flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3 text-xs"
            >
              <Toggle
                className="flex-1"
                checked={s.enabled}
                onChange={(on) => toggle(s.id, on)}
                label={
                  <>
                    <span className="font-medium">{s.label}</span>{" "}
                    <span className="text-[var(--color-muted)]">
                      {s.kind === "daily" &&
                        tr(
                          "schedule_daily_at",
                          { time: s.hhmm ?? "" },
                          `daily at ${s.hhmm ?? ""}`,
                        )}
                      {s.kind === "weekly" &&
                        tr(
                          "schedule_weekly_at",
                          { time: s.hhmm ?? "" },
                          `weekly at ${s.hhmm ?? ""}`,
                        )}
                      {s.kind === "once" &&
                        s.oneShotMs &&
                        tr(
                          "schedule_once_at",
                          { time: formatDate(s.oneShotMs) },
                          `once at ${formatDate(s.oneShotMs)}`,
                        )}
                    </span>
                  </>
                }
              />
              <button
                type="button"
                onClick={() => remove(s.id)}
                className="ms-auto text-xs text-[var(--color-muted)] hover:text-[var(--color-bad)]"
              >
                {tr("schedules_remove", undefined, "remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2 rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] p-3 text-xs">
        <Input
          type="text"
          value={labelDraft}
          onChange={(e) => setLabelDraft(e.target.value)}
          placeholder={tr(
            "settings_schedule_label_placeholder_v2",
            "Label (e.g. back up saves)",
          )}
          block={false}
          className="flex-1 text-xs"
        />
        <Input
          type="time"
          aria-label={tr("schedule_time_label", undefined, "Time of day")}
          value={hhmmDraft}
          onChange={(e) => setHhmmDraft(e.target.value)}
          block={false}
          className="text-xs"
        />
        <Button
          variant="primary"
          size="sm"
          onClick={add}
          disabled={!labelDraft.trim() || !/^\d\d:\d\d$/.test(hhmmDraft)}
        >
          {tr("schedules_add", undefined, "Add daily")}
        </Button>
      </div>
    </div>
  );
}

// 2.12.0: AuditLogPanel moved to its own top-level screen, now the
// Audit log tab of Activity & logs (/tasks?tab=audit). See
// screens/AuditLog/index.tsx — the table render is identical;
// only the rehousing changed.

/**
 * Settings backup/restore. Bundles all the localStorage keys that
 * encode user preferences (theme, lang, roster, notifications,
 * activity history, upload settings) plus the Tauri-managed
 * settings.json into one JSON document. User can save it to disk
 * and re-import to migrate to a new machine or roll back after a
 * config corruption.
 *
 * Note: the on-disk settings.json (~/.ps5upload/settings.json) is
 * authoritative for the cross-app fields it covers; on import we
 * write back to localStorage and let the next launch's userConfig
 * sync flush to disk.
 */
function BackupRestorePanel() {
  const tr = useTr();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { confirm, dialog } = useConfirm();

  // The bundle is every `ps5upload.` key (lib/settingsBackup): a prefix scan, so a new store is
  // captured without a list to keep up to date.
  const restoredMessage = (count: number) =>
    tr(
      "settings_backup_restored",
      { count },
      `Restored ${count} setting(s). Restart the app for all changes to take effect.`,
    );

  async function exportBundle() {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const bundle = buildBundle("manual");
      const noPairing = tr(
        "settings_backup_no_pairing",
        undefined,
        "Remote Play pairing and Wake keys are not in this file. On a new device, pair the console again.",
      );
      const fileName = `ps5upload-settings-${Date.now()}.json`;
      const json = JSON.stringify(bundle, null, 2);
      if (!isTauriEnv()) {
        const { browserDownloadText } = await import("../../lib/browserDownload");
        browserDownloadText(fileName, json, "application/json");
        setInfo(
          `${tr("settings_backup_downloaded", { name: fileName }, `Downloaded ${fileName}`)} ${noPairing}`,
        );
        return;
      }
      const { pickSaveDest } = await import("../../lib/pickSaveDest");
      const { writeTextFileToPath } = await import("../../lib/saveTextFile");
      const dest = await pickSaveDest({
        defaultPath: fileName,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!dest || typeof dest !== "string") return;
      await writeTextFileToPath(dest, json, fileName);
      setInfo(`${tr("settings_backup_saved", { path: dest }, `Saved to ${dest}`)} ${noPairing}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  /** Validate-and-apply for an import's raw JSON text (native and browser read paths). A copy
   *  of the current settings is kept first, so an import can be undone from the list below.
   *  Null: the person kept what is running (the import reloads the window), nothing changed. */
  async function applyBundleText(text: string): Promise<number | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(tr("settings_backup_not_json", undefined, "That file is not a settings bundle (it is not JSON)."));
    }
    // The import reloads the window, as the top bar's Reload does: the same question first.
    if (reloadWouldInterrupt()) {
      const go = await confirm({
        title: tr("topbar_reload_confirm_title", undefined, "Reload while work is running?"),
        message: tr(
          "topbar_reload_confirm_body",
          undefined,
          "Reloading restarts the app window. A Remote Play stream or Play Room ends, and running tasks disappear from this window until the app finds them again.",
        ),
        confirmLabel: tr("join_confirm_continue", undefined, "Continue"),
        destructive: true,
      });
      if (!go) return null;
    }
    // Best effort here: the user holds the file they import, and asked for exactly this.
    await backupBeforeChange("before-restore").catch(() => {});
    const n = applyBundle(parsed);
    // The stores in memory would write their state back over the import: start fresh.
    window.setTimeout(() => window.location.reload(), 1200);
    return n;
  }

  async function importBundle() {
    if (!isTauriEnv()) {
      fileInputRef.current?.click();
      return;
    }
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const { readTextFileFromPath } = await import("../../lib/saveTextFile");
      const { pickPath } = await import("../../lib/pickPath");
      // Not the system dialog directly: on Android it answers with a content:// URI, which
      // cannot be read as a file.
      const src = await pickPath({
        purpose: "settings",
        mode: "file",
        thisDevice: true,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!src) return;
      const text = await readTextFileFromPath(src);
      const restored = await applyBundleText(text);
      if (restored !== null) setInfo(restoredMessage(restored));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleBrowserFileInput(
    e: React.ChangeEvent<HTMLInputElement>,
  ) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file name later
    if (!file) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const text = await file.text();
      const restored = await applyBundleText(text);
      if (restored !== null) setInfo(restoredMessage(restored));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "settings_backup_hint_v2",
          undefined,
          "Bundle theme, PS5 roster, notification history, activity log, and other preferences into one JSON file, to restore after wiping the app's storage or on another machine. Console pairings, the Collection, saved servers' passwords and backport libraries are not included.",
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          onClick={exportBundle}
          loading={busy}
          leftIcon={<Download size={12} />}
        >
          {tr("settings_backup_export", undefined, "Export bundle")}
        </Button>
        <Button variant="secondary" size="sm" onClick={importBundle} disabled={busy}>
          {tr("settings_backup_import", undefined, "Import bundle…")}
        </Button>
        {/* Hidden — the browser's own file picker, triggered programmatically
            by importBundle() when !isTauriEnv(). Desktop uses the native
            dialog instead (see importBundle). */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => void handleBrowserFileInput(e)}
        />
      </div>
      {info && (
        <div className="flex items-center gap-1 text-xs text-[var(--color-good)]">
          <CheckCircle2 size={11} />
          {info}
        </div>
      )}
      {error && (
        <div className="flex items-start gap-1 text-xs text-[var(--color-bad)]">
          <AlertTriangle size={11} className="mt-0.5 shrink-0" />
          {error}
        </div>
      )}
      <div className="border-t border-[var(--color-border)] pt-3">
        <SettingsBackups />
      </div>
      {dialog}
    </div>
  );
}

/** The four themes, lights on the left and darks on the right, each with a
 *  swatch of its window, card and accent. The theme button elsewhere flips
 *  between the last light and last dark picked here. */
function ThemePicker() {
  const tr = useTr();
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const options: Array<{
    value: Theme;
    label: string;
    description: string;
    icon: React.ReactNode;
    /** Window, card, accent — literal colours, so every card previews its
     *  own theme whichever theme is showing. */
    swatch: [string, string, string];
  }> = [
    {
      value: "light",
      label: tr("theme_light", undefined, "Light"),
      description: tr(
        "theme_light_hint",
        undefined,
        "Daytime colours, high readability.",
      ),
      icon: <Sun size={14} />,
      swatch: ["#f5f5f7", "#ffffff", "#0064d2"],
    },
    {
      value: "dark",
      label: tr("theme_dark", undefined, "Dark"),
      description: tr(
        "theme_dark_hint",
        undefined,
        "Default. Slight surface elevation, balanced contrast.",
      ),
      icon: <Moon size={14} />,
      swatch: ["#1e1e20", "#2a2a2c", "#4da3ff"],
    },
    {
      value: "peach",
      label: tr("theme_peach", undefined, "Peach"),
      description: tr(
        "theme_peach_hint",
        undefined,
        "A warmer light: cream window, burnt-peach accent.",
      ),
      icon: <Sunrise size={14} />,
      swatch: ["#fbf4ee", "#ffffff", "#c2410c"],
    },
    {
      value: "oled",
      label: tr("theme_oled", undefined, "OLED"),
      description: tr(
        "theme_oled_hint",
        undefined,
        "Dark on pure black, so an OLED screen's pixels stay off.",
      ),
      icon: <MoonStar size={14} />,
      swatch: ["#000000", "#0e0e10", "#4da3ff"],
    },
  ];
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => setTheme(o.value)}
          aria-pressed={theme === o.value}
          className={`flex w-full items-start gap-2 rounded-[var(--radius-card)] border p-3 text-start transition-colors ${
            theme === o.value
              ? "border-[var(--glass-edge)] bg-[var(--color-pill)] shadow-[var(--edge-highlight),var(--shadow-1)]"
              : "border-[var(--color-border-strong)] hover:bg-[var(--color-surface)]"
          }`}
        >
          <span className="icon-disc !h-7 !w-7" aria-hidden>{o.icon}</span>
          <span className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-sm font-medium">
              {o.label}
              <span
                className="inline-flex overflow-hidden rounded-full border border-[var(--color-border-strong)]"
                aria-hidden
              >
                {o.swatch.map((c, i) => (
                  <span key={i} className="h-3 w-3" style={{ background: c }} />
                ))}
              </span>
            </div>
            <div className="text-xs text-[var(--color-muted)]">
              {o.description}
            </div>
          </span>
          {theme === o.value && (
            <CheckCircle2 size={14} className="shrink-0 text-[var(--color-accent-bright)]" />
          )}
        </button>
      ))}
    </div>
  );
}

/** Lets the user rescale the whole UI. Every size in the app is rem-based off
 *  one root font-size, so this one control resizes text, padding, icons, and
 *  controls together — the durable, cross-platform fix for Android's system
 *  Font/Display-size inflation clipping list rows to "ps5-image…". */
function TextSizePicker() {
  const tr = useTr();
  const scale = useUiScaleStore((s) => s.scale);
  const setScale = useUiScaleStore((s) => s.setScale);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-xs text-[var(--color-muted)]">
        <ALargeSmall size={14} />
        {tr(
          "settings_text_size_hint",
          undefined,
          "Resize the whole app. Pick a smaller size if text is cut off (“ps5-image…”) on your phone.",
        )}
      </div>
      {/* Stepper row: each button is a percentage of the designed size. The
          buttons themselves sit OUTSIDE the rem flow (fixed text-[13px]) so
          they stay tappable even when the user has scaled the app very small. */}
      <div className="flex flex-wrap gap-2" role="group" aria-label={tr("settings_section_text_size", undefined, "Text size")}>
        {UI_SCALE_STEPS.map((step) => {
          const active = Math.abs(step - scale) < 0.001;
          return (
            <button
              key={step}
              type="button"
              onClick={() => setScale(step)}
              aria-pressed={active}
              className="chip min-h-8 min-w-[3rem] justify-center px-3 py-1.5 text-[13px] max-md:min-h-11"
            >
              {uiScaleLabel(step)}
              {Math.abs(step - 1) < 0.001 && (
                <span className="ms-1 text-xs text-[var(--color-muted)]">
                  {tr("settings_text_size_default", undefined, "default")}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Upload speed limit (bandwidth cap). 0 = no limit. The same stored
 *  `bandwidthCapMbps` as the Upload screen's card, with the same wording and
 *  half-MB/s steps; the engine holds every lane of a job to it together. */
function BandwidthControl({
  value,
  onChange,
}: {
  value: number;
  onChange: (n: number) => void;
}) {
  const tr = useTr();
  return (
    <div className="text-sm">
      <div className="flex items-center gap-2">
        <Gauge size={14} className="shrink-0 text-[var(--color-muted)]" />
        <label htmlFor="bw-cap" className="font-medium">
          {tr("bandwidth_cap_label", undefined, "Upload speed limit")}
        </label>
        <Input
          id="bw-cap"
          type="number"
          min={0}
          step={0.5}
          value={value || ""}
          placeholder="0"
          inputMode="decimal"
          onChange={(e) => {
            const n = parseFloat(e.target.value);
            onChange(Number.isFinite(n) && n > 0 ? n : 0);
          }}
          block={false}
          className="w-20 tabular-nums"
        />
        <span className="text-xs text-[var(--color-muted)]">{tr("upload_unit_mbs", "MB/s")}</span>
      </div>
      <div className="mt-0.5 text-xs text-[var(--color-muted)]">
        {value > 0
          ? tr(
              "bandwidth_cap_on_hint_v2",
              { n: value },
              `All uploads together are held to about ${value} MB/s, from the next upload started. Set to 0 to remove the limit.`,
            )
          : tr(
              "bandwidth_cap_off_hint_v3",
              undefined,
              "No limit. Set one if uploads saturate your Wi-Fi/LAN and make other devices lag. It applies to every upload, from Upload & Install, the queue and Files, from the next one started.",
            )}
      </div>
    </div>
  );
}

/**
 * Cached cover art: how much is stored, and a way to remove it.
 *
 * The engine keeps artwork on disk so a screen full of covers costs one
 * console read per title rather than one per visit. That art outlives the
 * game it came from — the files remain after a title is uninstalled — so
 * it should be visible and removable rather than quietly accumulating.
 */
function ArtworkCachePanel() {
  const tr = useTr();
  const [stats, setStats] = useState<ArtworkCacheStats | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await invoke<Partial<ArtworkCacheStats>>("cache_artwork_stats");
      setStats({ files: r?.files ?? 0, bytes: r?.bytes ?? 0 });
    } catch {
      // An engine that cannot report the cache is not an error worth
      // showing here — the rest of Settings still works.
      setStats(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function clear() {
    setBusy(true);
    setError(null);
    try {
      await invoke("cache_artwork_clear");
      // Drop the session copies too, or the UI would keep showing images
      // the engine has just deleted.
      clearIconMemoryCache();
      await load();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const empty = !stats || stats.files === 0;
  return (
    <div className="space-y-3">
      <p className="text-sm text-[var(--color-muted)]">
        {tr(
          "settings_artwork_cache_explain_v3",
          undefined,
          "Game covers and the small previews of screenshots and clips are kept where the engine runs (this computer, or the server for the web version) so they load instantly instead of being read from your PS5 every time. Covers are refreshed automatically, and removed for a console when you install or uninstall a game there.",
        )}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium">
          {empty
            ? tr("settings_artwork_cache_empty", undefined, "Nothing cached")
            : `${stats.files} · ${formatBytes(stats.bytes)}`}
        </span>
        <Button variant="ghost" onClick={clear} disabled={busy || empty}>
          {tr("settings_artwork_cache_clear", undefined, "Clear cached artwork")}
        </Button>
      </div>
      {error && <ErrorCard title={error} onRetry={() => void clear()} />}
    </div>
  );
}

/**
 * Danger zone: factory-reset. On desktop and Android this deletes the whole
 * app data folder (~/.ps5upload: settings, pairings, the Collection, saved
 * servers and their passwords, backport libraries, install history, jobs,
 * events, logs, caches, crash reports) plus localStorage, and reloads fresh.
 * The browser build can only clear its own localStorage; the engine's data
 * on the server stays. Nothing on the PS5 is touched. Gated behind a
 * destructive confirm dialog that names all of it.
 */
function ResetPanel() {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tauri = isTauriEnv();

  async function doReset() {
    const ok = await confirm({
      title: tr("reset_confirm_title", undefined, "Reset PS5Upload?"),
      message: tauri
        ? tr(
            "reset_confirm_body_v2",
            undefined,
            "This permanently deletes ALL local PS5Upload data: settings, your saved PS5s and their pairings, the Collection, saved servers and their passwords, backport libraries, install history, jobs and events, activity/queue history, logs, payload caches, and crash reports. It does NOT touch anything on your PS5. The app reloads to a fresh state. This can't be undone.",
          )
        : tr(
            "reset_confirm_body_browser",
            undefined,
            "This clears every setting and saved state this browser keeps for PS5Upload, and the page reloads fresh. The engine's own data on the server (console pairings, the Collection, saved servers, backport libraries, install history, logs) is not touched, and nothing on your PS5 is. Settings shared with other browsers that use this engine go back to their defaults there too. This can't be undone.",
          ),
      confirmLabel: tr("reset_confirm_action", undefined, "Delete everything"),
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await resetAllAppData();
      const resetAt = Date.now();
      // A phone's engine runs inside the app and still holds its data in memory: the reset
      // finishes when the process has ended and the app is opened again.
      if (tauri && isMobile()) {
        const close = await confirm({
          title: tr("reset_mobile_finish_title", undefined, "One more step"),
          message: tr(
            "reset_mobile_finish_body",
            undefined,
            "Your data is deleted. PS5Upload has to close to finish the reset. Open it again afterwards.",
          ),
          confirmLabel: tr("reset_mobile_finish_action", undefined, "Close PS5Upload"),
        });
        if (close) {
          // The WebView writes the cleared storage to disk a few seconds later; ended before
          // that, the old settings would be back on the next launch.
          await new Promise((r) => setTimeout(r, Math.max(0, 6000 - (Date.now() - resetAt))));
          await invoke("app_close_after_reset").catch(() => {});
        }
      }
      // Reload so every store re-initialises from defaults.
      window.location.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-[var(--color-muted)]">
        {tauri
          ? tr(
              "reset_hint_v2",
              undefined,
              "Wipe every local trace of PS5Upload and start over: settings, saved PS5s and their pairings, the Collection, saved servers and their passwords, backport libraries, install history, jobs and events, activity/queue history, logs, payload caches, and crash reports. Nothing on your PS5 is affected. Backup / restore above does not cover pairings, the Collection, server passwords or backport libraries.",
            )
          : tr(
              "reset_hint_browser",
              undefined,
              "Clear every setting and saved state this browser keeps for PS5Upload and start over. What the engine keeps on its server (console pairings, the Collection, saved servers, backport libraries, install history, logs) is not touched, and nothing on your PS5 is affected.",
            )}
      </p>
      <button
        type="button"
        onClick={doReset}
        disabled={busy}
        className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--color-bad)] px-3 py-1.5 text-xs text-[var(--color-bad)] hover:bg-[var(--color-bad)] hover:text-[var(--color-accent-contrast)] disabled:opacity-50 max-md:min-h-11 max-md:px-4"
      >
        {busy ? (
          <Spinner size={12} tone="inherit" />
        ) : (
          <Trash2 size={11} />
        )}
        {tr("reset_action", undefined, "Reset all settings & data")}
      </button>
      {error && (
        <div className="flex items-start gap-1 text-xs text-[var(--color-bad)]">
          <AlertTriangle size={11} className="mt-0.5 shrink-0" />
          {error}
        </div>
      )}
      {dialog}
    </div>
  );
}

/** `/settings#updates` lands here, each time it is asked for, also from further down the page. */
function UpdatesAnchor() {
  const { hash, key } = useLocation();
  const here = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const section = here.current?.parentElement;
    if (hash === "#updates" && section) return scrollToAndStay(section);
  }, [hash, key]);
  return <div ref={here} hidden />;
}

/** Renders the update state + controls. Pulls straight from
 *  `useUpdateStore` so the same sidebar badge that indicates
 *  "available" also drives this card's main CTA. */
function UpdatesPanel() {
  const { confirmInstall, guardDialog } = useApkInstallGuard();
  const tr = useTr();
  const phase = useUpdateStore((s) => s.phase);
  const checkNow = useUpdateStore((s) => s.checkNow);
  const download = useUpdateStore((s) => s.download);
  const dismissDownload = useUpdateStore((s) => s.dismissDownload);
  const install = useUpdateStore((s) => s.install);
  const installing = useUpdateStore((s) => s.installing);
  const autoInstallEnabled = useUpdateStore((s) => s.autoInstallEnabled);
  const setAutoInstallEnabled = useUpdateStore((s) => s.setAutoInstallEnabled);
  const installOnQuitEnabled = useUpdateStore((s) => s.installOnQuitEnabled);
  const setInstallOnQuitEnabled = useUpdateStore((s) => s.setInstallOnQuitEnabled);
  const installOnQuitArmed = useUpdateStore((s) => s.installOnQuitArmed);
  const installFallback = useUpdateStore((s) => s.installFallback);
  const skippedVersion = useUpdateStore((s) => s.skippedVersion);
  const skipVersion = useUpdateStore((s) => s.skipVersion);
  const unskipVersion = useUpdateStore((s) => s.unskipVersion);
  const autoCheckEnabled = useUpdateStore((s) => s.autoCheckEnabled);
  const setAutoCheckEnabled = useUpdateStore((s) => s.setAutoCheckEnabled);
  const channel = useUpdateStore((s) => s.channel);
  const setChannel = useUpdateStore((s) => s.setChannel);
  const lastInstall = useUpdateStore((s) => s.lastInstall);
  const retryInstall = useUpdateStore((s) => s.retryInstall);
  const oldDownloads = useUpdateStore((s) => s.oldDownloads);
  const removeOldDownloads = useUpdateStore((s) => s.removeOldDownloads);
  // Mobile: the store's download() opens the APK URL (or the release
  // page) in the system browser instead of saving to ~/Downloads —
  // that flow can't work in Android's sandbox. Relabel the CTA so it
  // doesn't promise an in-app download, and show it even when the
  // manifest has no APK asset (the release page is always a target).
  const mobile = isMobile();

  const mirrors = useUpdateMirrors();
  const desktopSource = useUpdateStore((s) => s.downloadProgress?.source);
  const apkSource = useApkUpdateStore((s) => (s.step.kind === "downloading" ? s.step.source : undefined));

  const [busy, setBusy] = useState(false);

  const handleCheck = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await checkNow();
    } finally {
      setBusy(false);
    }
  };

  // The updater's own log (updates/update.log): what the last installs did, for a report.
  const handleOpenLog = async () => {
    const toast = useToastStore.getState().push;
    try {
      if (!(await updateOpenLog())) {
        toast({ tone: "info", message: tr("update_no_log", undefined, "There is no update log yet.") });
      }
    } catch (e) {
      toast({
        tone: "warn",
        message: tr(
          "update_open_log_failed",
          { message: e instanceof Error ? e.message : String(e) },
          "Couldn't open the update log: {message}",
        ),
      });
    }
  };

  const handleDownload = async () => {
    if (busy) return;
    if (!(await confirmInstall())) return;
    setBusy(true);
    try {
      await download();
    } finally {
      setBusy(false);
    }
  };

  const resultForNotes =
    phase.kind === "available" ||
    phase.kind === "downloading" ||
    phase.kind === "downloaded" ||
    phase.kind === "download-failed"
      ? phase.result
      : null;

  const canDownload =
    phase.kind === "available" || phase.kind === "download-failed";
  const hasPlatformBundle =
    resultForNotes?.download_url && resultForNotes.download_url.length > 0;
  // Android with the installer bridge: download and install inside the app.
  const apkInstall = mobile && !!hasPlatformBundle && apkUpdaterAvailable();

  // While it downloads, the place the bytes come from now: it can change on the way.
  const source =
    "result" in phase
      ? ((phase.kind === "downloading" ? (mobile ? apkSource : desktopSource) : undefined) ??
        phase.result.source)
      : undefined;

  // The last install failed (#611): say why, and offer it again or the download page. "Try
  // again" only while that version is the one on offer.
  const failed = lastInstall && !lastInstall.installed ? lastInstall : null;
  const canRetry = failedInstall({ lastInstall }, resultForNotes?.latest_version) != null;

  return (
    <div className="flex flex-col gap-3">
      {guardDialog}
      <StatusRow phase={phase} anySource={mirrors.length > 0} />
      <UpdateSourceLine mirrors={mirrors} source={source} />
      {phase.kind === "downloading" && !mobile && <UpdateDownloadProgressRow />}
      {failed && (
        <div className="rounded-[var(--radius-card)] border border-[var(--color-warn)] bg-[var(--color-surface)] p-3 text-xs">
          <div className="mb-1 font-medium text-[var(--color-warn)]">
            {tr("update_install_failed_title", undefined, "Update didn't install")}
          </div>
          <div className="text-[var(--color-muted)]">
            {tr(
              "update_install_failed_body",
              { version: failed.version },
              "v{version} couldn't be installed, so PS5Upload is still on the old version.",
            )}
          </div>
          {failed.message && (
            <div className="mt-1 break-words font-mono text-[var(--color-text)]">
              {tr("update_install_failed_reason", { message: failed.message }, "Reason: {message}")}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {canRetry && (
              <button
                type="button"
                disabled={installing || phase.kind === "downloading"}
                onClick={() => void retryInstall()}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] bg-[var(--color-accent-solid)] px-3 py-1.5 text-xs font-medium text-[var(--color-accent-contrast)] disabled:opacity-60 max-md:min-h-11"
              >
                {installing || phase.kind === "downloading" ? (
                  <Spinner size={12} tone="inherit" />
                ) : (
                  <RefreshCw size={12} />
                )}
                {tr("update_try_again", undefined, "Try again")}
              </button>
            )}
            <button
              type="button"
              onClick={() => void openExternalUrl(releasePageUrl(failed.version))}
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--color-border)] px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)] max-md:min-h-11"
            >
              <ExternalLink size={12} />
              {tr("update_download_page", undefined, "Download page")}
            </button>
            {!mobile && (
              <button
                type="button"
                data-testid="update-quit-manual"
                onClick={() => void updateQuitForManualInstall()}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--color-border)] px-3 py-1.5 text-xs"
              >
                <Power size={12} />
                {tr("update_quit_app", undefined, "Quit PS5Upload")}
              </button>
            )}
          </div>
          {!mobile && (
            <div className="mt-2 text-xs text-[var(--color-muted)]">
              {tr(
                "update_manual_hint",
                undefined,
                "To install it by hand, download it first, then quit PS5Upload before you replace the app. Closing the window can leave it running, and your system then says it's still open.",
              )}
            </div>
          )}
        </div>
      )}
      {!mobile && oldDownloads > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
          <span>
            {tr(
              "update_old_downloads",
              { count: oldDownloads },
              "{count} old update downloads are in your Downloads folder.",
            )}
          </span>
          <button
            type="button"
            onClick={() => void removeOldDownloads()}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--color-border)] px-2.5 py-1 text-xs hover:bg-[var(--color-surface-3)] max-md:min-h-11"
          >
            <Trash2 size={12} />
            {tr("update_old_downloads_remove", undefined, "Remove")}
          </button>
        </div>
      )}
      {apkInstall && resultForNotes && (
        <ApkUpdateStatus result={resultForNotes} failed={phase.kind === "download-failed"} />
      )}
      {resultForNotes && (
        <ReleaseNotes
          version={resultForNotes.latest_version}
          notes={resultForNotes.notes}
          pubDate={resultForNotes.pub_date}
        />
      )}
      {phase.kind === "downloaded" && (
        <div className="rounded-[var(--radius-card)] border border-[var(--color-good)] bg-[var(--color-surface)] p-3 text-xs">
          <div className="mb-1 font-medium text-[var(--color-good)]">
            {tr(
              "update_downloaded_title",
              undefined,
              "Downloaded. Finish installing:",
            )}
          </div>
          <div className="mb-2 font-mono text-[var(--color-text)]">
            {phase.download.path}
          </div>
          {phase.download.can_install && canRetry ? null : phase.download.can_install ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={installing}
                onClick={() => void install()}
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] bg-[var(--color-accent-solid)] px-3 py-1.5 text-xs font-medium text-[var(--color-accent-contrast)] disabled:opacity-60 max-md:min-h-11"
              >
                {installing ? <Spinner size={12} tone="inherit" /> : <RefreshCw size={12} />}
                {tr("update_install_restart", undefined, "Install and restart")}
              </button>
              <span className="text-[var(--color-muted)]">
                {phase.download.needs_password
                  ? tr(
                      "update_install_password_hint",
                      undefined,
                      "Asks for your password, installs the new package and restarts PS5Upload. Wait for running transfers to finish first.",
                    )
                  : tr(
                      "update_install_restart_hint",
                      undefined,
                      "PS5Upload closes, installs the new version and opens again. Wait for running transfers to finish first.",
                    )}
              </span>
              {installOnQuitArmed && (
                <span className="w-full text-[var(--color-muted)]">
                  {tr(
                    "update_install_on_quit_armed",
                    { version: phase.result.latest_version },
                    "Or quit PS5Upload: v{version} is installed then, and the app stays closed.",
                  )}
                </span>
              )}
            </div>
          ) : (
          <>
          {installFallback && (
            <div className="mb-2 text-[var(--color-warn)]">
              {installFallback === "pkexec-cancelled"
                ? tr(
                    "update_pkexec_cancelled",
                    undefined,
                    "The password prompt was closed and nothing was installed. To install, run the command below.",
                  )
                : installFallback === "pkexec-unavailable"
                  ? tr(
                      "update_pkexec_unavailable",
                      undefined,
                      "PS5Upload couldn't ask for your password here. To install, run the command below.",
                    )
                  : tr(
                      "update_pkexec_failed",
                      { message: installFallback },
                      "The install didn't finish ({message}). To install, run the command below.",
                    )}
            </div>
          )}
          <ol className="list-inside list-decimal space-y-0.5 text-[var(--color-muted)]">
            <li>{tr("update_step_quit", undefined, "Quit PS5Upload.")}</li>
            {phase.download.install_command ? (
              <li>
                {tr("update_step_run_command", undefined, "Run this in a terminal:")}
                <span className="mt-1 flex items-start gap-2">
                  <code className="min-w-0 flex-1 break-all rounded bg-[var(--color-surface-3)] px-2 py-1 font-mono text-[var(--color-text)]">
                    {phase.download.install_command}
                  </code>
                  <button
                    type="button"
                    className="shrink-0 underline-offset-2 hover:underline"
                    onClick={() => void writeClipboard(phase.download.install_command ?? "")}
                  >
                    {tr("copy", undefined, "Copy")}
                  </button>
                </span>
              </li>
            ) : (
              <li>{pickInstallHint(phase.download.path, tr)}</li>
            )}
            <li>
              {tr("update_step_launch", undefined, "Launch the new version.")}
            </li>
          </ol>
          </>
          )}
          <button
            type="button"
            onClick={dismissDownload}
            className="mt-2 text-xs underline-offset-2 hover:underline"
          >
            {tr("update_dismiss", undefined, "Dismiss")}
          </button>
        </div>
      )}
      {/* Install by itself: desktop copies that can (the switch does nothing elsewhere, so it is
          not shown on a phone). It waits for transfers to finish before restarting. */}
      {!mobile && isTauriEnv() && (
        <Toggle
          checked={autoInstallEnabled}
          onChange={(checked) => setAutoInstallEnabled(checked)}
          label={
            <span className="font-medium text-[var(--color-text)]">
              {tr("update_autoinstall_label", undefined, "Install updates automatically")}
            </span>
          }
          hint={tr(
            "update_autoinstall_hint_v2",
            undefined,
            "Downloads a new release, waits until nothing is transferring, then installs it and restarts PS5Upload. Works for the Windows installer and zip, macOS, and the Linux AppImage; a .deb or .rpm install asks for your password, so it waits for you to click Install.",
          )}
          className="text-xs"
        />
      )}
      {!mobile && isTauriEnv() && (
        <Toggle
          checked={installOnQuitEnabled}
          onChange={(checked) => setInstallOnQuitEnabled(checked)}
          label={
            <span className="font-medium text-[var(--color-text)]">
              {tr("update_install_on_quit_label", undefined, "Install updates when I quit")}
            </span>
          }
          hint={tr(
            "update_install_on_quit_hint_v2",
            undefined,
            "With automatic checks on, a new release is downloaded in the background and installed as you quit PS5Upload, never while something is transferring, and the app stays closed. A .deb or .rpm install asks for your password, so it waits for the Install button.",
          )}
          className="text-xs"
        />
      )}
      {/* Auto-check preference (default on). When off, the launch check is
          skipped entirely — the user drives updates from the button below. */}
      <Toggle
        checked={autoCheckEnabled}
        onChange={(checked) => setAutoCheckEnabled(checked)}
        label={
          <span className="font-medium text-[var(--color-text)]">
            {tr(
              "update_autocheck_label",
              undefined,
              "Check for updates automatically",
            )}
          </span>
        }
        hint={tr(
          "update_autocheck_hint",
          undefined,
          "Looks for a new release on launch (at most once a day) and notifies you if one is available.",
        )}
        className="text-xs"
      />
      {/* Channel. Every release is published as a pre-release and promoted by
          hand once it has been checked on real hardware, so the stable channel
          means "someone signed this off" rather than merely "newest". Opting
          into pre-releases is deliberate and persists across restarts. */}
      <Toggle
        checked={channel === "prerelease"}
        onChange={(checked) => setChannel(checked ? "prerelease" : "stable")}
        label={
          <span className="font-medium text-[var(--color-text)]">
            {tr(
              "update_channel_prerelease_label",
              undefined,
              "Get pre-release versions",
            )}
          </span>
        }
        hint={tr(
          "update_channel_prerelease_hint",
          undefined,
          "Offers new releases as soon as they are published, before they have been checked on real hardware. Leave this off to be offered only releases that have been verified.",
        )}
        className="text-xs"
      />
      <UpdateSourceSetting mirrors={mirrors} />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handleCheck}
          disabled={busy || phase.kind === "downloading"}
          className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)] disabled:opacity-50 max-md:min-h-11 max-md:px-4"
        >
          <RefreshCw size={12} className={busy ? "animate-spin" : ""} />
          {tr("check_updates", undefined, "Check for updates")}
        </button>
        {!mobile && isTauriEnv() && (
          <button
            type="button"
            onClick={() => void handleOpenLog()}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)] max-md:min-h-11 max-md:px-4"
          >
            <FileText size={12} />
            {tr("update_open_log", undefined, "Open update log")}
          </button>
        )}
        {canDownload && mobile && (
          <button
            type="button"
            onClick={handleDownload}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-full bg-[image:var(--accent-fill)] px-3.5 py-1.5 text-xs font-semibold text-[var(--color-accent-contrast)] shadow-[var(--accent-glow)] hover:brightness-105 disabled:opacity-50"
          >
            {apkInstall ? <Download size={12} /> : <ExternalLink size={12} />}
            {apkInstall
              ? tr(
                  "update_apk_install_button",
                  { version: resultForNotes?.latest_version ?? "" },
                  "Download and install v{version}",
                )
              : hasPlatformBundle
              ? isIOS()
                ? tr(
                    "update_open_ipa_button",
                    { version: resultForNotes?.latest_version ?? "" },
                    "Get v{version} .ipa in browser",
                  )
                : tr(
                    "update_open_apk_button",
                    { version: resultForNotes?.latest_version ?? "" },
                    "Get v{version} APK in browser",
                  )
              : tr("update_open_release_page", undefined, "Open download page")}
          </button>
        )}
        {canDownload && !mobile && hasPlatformBundle && (
          <button
            type="button"
            onClick={handleDownload}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-full bg-[image:var(--accent-fill)] px-3.5 py-1.5 text-xs font-semibold text-[var(--color-accent-contrast)] shadow-[var(--accent-glow)] hover:brightness-105 disabled:opacity-50"
          >
            <Download size={12} />
            {tr(
              "update_download_button",
              { version: resultForNotes?.latest_version ?? "" },
              "Download v{version}",
            )}
          </button>
        )}
        {canDownload &&
          resultForNotes &&
          (skippedVersion === resultForNotes.latest_version ? (
            <span className="inline-flex items-center gap-2 text-xs text-[var(--color-muted)]">
              {tr(
                "update_skipped_note",
                { version: resultForNotes.latest_version },
                "You skipped v{version}.",
              )}
              <button
                type="button"
                onClick={unskipVersion}
                className="underline-offset-2 hover:underline"
              >
                {tr("update_unskip", undefined, "Don't skip")}
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={skipVersion}
              className="text-xs text-[var(--color-muted)] underline-offset-2 hover:text-[var(--color-text)] hover:underline max-md:min-h-11"
            >
              {tr("update_skip_version", undefined, "Skip this version")}
            </button>
          ))}
        {canDownload && !mobile && !hasPlatformBundle && (
          <span className="text-xs text-[var(--color-muted)]">
            {tr(
              "update_no_platform_bundle",
              undefined,
              "No download for your platform in this release.",
            )}
          </span>
        )}
      </div>
    </div>
  );
}

/** Per-platform hint about how to install the downloaded file.
 *  Branch on the filename extension — more reliable than reading
 *  `navigator.userAgent` at runtime. Takes a `tr` so it can pull the
 *  current-language string at call time (the function isn't a React
 *  component and can't use the hook directly). */
function pickInstallHint(
  downloadPath: string,
  tr: (
    key: string,
    vars?: Record<string, string | number>,
    fallback?: string,
  ) => string,
): string {
  const lower = downloadPath.toLowerCase();
  if (lower.endsWith(".dmg")) {
    return tr(
      "install_hint_dmg",
      undefined,
      "Double-click the .dmg, drag PS5Upload into Applications, replace when asked.",
    );
  }
  if (lower.endsWith("-setup.exe")) {
    return tr(
      "install_hint_setup_exe",
      undefined,
      "The installer has opened: follow it, and it updates PS5Upload in place.",
    );
  }
  if (lower.endsWith(".zip")) {
    return tr(
      "install_hint_zip",
      undefined,
      "Extract the zip and replace the existing PS5Upload with the new one.",
    );
  }
  return tr(
    "install_hint_generic",
    undefined,
    "Replace the existing PS5Upload with the newly downloaded file.",
  );
}

/** The desktop download's bar, how much of how much, and the way to stop it. */
function UpdateDownloadProgressRow() {
  const tr = useTr();
  const progress = useUpdateStore((s) => s.downloadProgress);
  const cancelDownload = useUpdateStore((s) => s.cancelDownload);
  const received = progress?.received ?? 0;
  const total = progress?.total ?? 0;
  return (
    <div className="flex flex-col gap-1 text-xs">
      <ApkProgress received={received} total={total} />
      <div className="flex flex-wrap items-center gap-3 text-[var(--color-muted)]">
        {received > 0 && (
          <span>
            {total > 0
              ? tr(
                  "update_download_size",
                  { received: formatBytes(received), total: formatBytes(total) },
                  "{received} of {total}",
                )
              : formatBytes(received)}
          </span>
        )}
        <button
          type="button"
          onClick={() => void cancelDownload()}
          className="underline-offset-2 hover:text-[var(--color-text)] hover:underline max-md:min-h-11"
        >
          {tr("update_download_cancel", undefined, "Cancel download")}
        </button>
      </div>
    </div>
  );
}

/** One-line summary of the current phase — the line the sidebar badge
 *  corresponds to. Kept minimal so the eye lands on the CTA below it. */
function StatusRow({ phase, anySource }: { phase: UpdatePhase; anySource: boolean }) {
  const tr = useTr();
  if (phase.kind === "idle") {
    return (
      <div className="text-xs text-[var(--color-muted)]">
        {tr(
          "update_idle_v2",
          undefined,
          "Not checked yet. With automatic checks on, the app looks in the background at launch, at most once a day.",
        )}
      </div>
    );
  }
  if (phase.kind === "checking") {
    return (
      <div className="inline-flex items-center gap-2 text-xs text-[var(--color-muted)]">
        <Spinner size={12} />
        {anySource
          ? tr("update_checking_any", undefined, "Checking for updates…")
          : tr("update_checking", undefined, "Checking GitHub releases…")}
      </div>
    );
  }
  if (phase.kind === "error") {
    return (
      <div className="inline-flex items-start gap-2 text-xs text-[var(--color-bad)]">
        <AlertTriangle size={12} className="mt-0.5 shrink-0" />
        <span>
          {tr(
            "update_check_error",
            { message: phase.message },
            `Couldn't check for updates: ${phase.message}`,
          )}
        </span>
      </div>
    );
  }
  if (phase.kind === "up-to-date") {
    return (
      <div className="inline-flex items-center gap-2 text-xs text-[var(--color-good)]">
        <CheckCircle2 size={12} />
        {tr(
          "update_up_to_date",
          { version: phase.result.current_version },
          `You're on the latest (v${phase.result.current_version}).`,
        )}
      </div>
    );
  }
  if (phase.kind === "available") {
    return (
      <div className="inline-flex items-center gap-2 text-xs text-[var(--color-accent)]">
        <Download size={12} />
        {tr(
          "update_available_msg",
          {
            latest: phase.result.latest_version,
            current: phase.result.current_version,
          },
          `v${phase.result.latest_version} is available — you're on v${phase.result.current_version}.`,
        )}
      </div>
    );
  }
  if (phase.kind === "downloading") {
    return (
      <div className="inline-flex items-center gap-2 text-xs text-[var(--color-accent)]">
        <Spinner size={12} tone="accent" />
        {tr(
          "update_downloading",
          { version: phase.result.latest_version },
          `Downloading v${phase.result.latest_version}…`,
        )}
      </div>
    );
  }
  if (phase.kind === "downloaded") {
    return (
      <div className="inline-flex items-center gap-2 text-xs text-[var(--color-good)]">
        <CheckCircle2 size={12} />
        {tr(
          "update_downloaded_status",
          { version: phase.result.latest_version },
          `v${phase.result.latest_version} downloaded — installer opened.`,
        )}
      </div>
    );
  }
  // download-failed
  return (
    <div className="inline-flex items-start gap-2 text-xs text-[var(--color-bad)]">
      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
      <span>
        {tr(
          "update_download_error",
          { message: phase.message },
          `Download failed: ${phase.message}`,
        )}
      </span>
    </div>
  );
}

function ReleaseNotes({
  version,
  notes,
  pubDate,
}: {
  version: string;
  notes: string;
  pubDate: string;
}) {
  const tr = useTr();
  if (!notes.trim()) return null;
  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
      <div className="mb-1 flex items-center justify-between text-xs uppercase tracking-wide text-[var(--color-muted)]">
        <span>
          {tr("whats_new_in", { version }, `What's new in v${version}`)}
        </span>
        {pubDate && (
          <span className="font-mono">
            {pubDate.slice(0, 10) /* YYYY-MM-DD */}
          </span>
        )}
      </div>
      <div className="max-h-64 overflow-auto text-xs leading-relaxed text-[var(--color-text)]">
        <MarkdownView source={notes} />
      </div>
    </div>
  );
}

/* ModeCard removed along with the Fast/Safe resume picker. If we
 * reintroduce the choice later, restore from the commit that added
 * register.c (user rejected Safe mode because it hashed every remote
 * file and crashed the payload on large libraries). */

/** Files' folder sizes (#974): off by default, nothing is measured unless asked. The engine reads
 *  the switch from the shared settings, so every app and the web UI of one engine share it. */
function FolderSizesSection() {
  const tr = useTr();
  const keepFresh = useKeepSizesFresh((s) => s.keepFresh);
  const setKeepFresh = useKeepSizesFresh((s) => s.setKeepFresh);
  return (
    <Section title={tr("settings_card_folder_sizes", undefined, "Folder sizes")}>
      <Toggle
        checked={keepFresh}
        onChange={(checked) => setKeepFresh(checked)}
        label={tr("settings_keep_sizes_fresh", undefined, "Keep folder sizes fresh")}
        hint={tr(
          "settings_keep_sizes_fresh_hint",
          undefined,
          "Counts again the folder sizes Files already knows, at most once a day, only in folders you open, and only while nothing else runs on the console. Off: a size is counted only when you choose Measure size.",
        )}
      />
    </Section>
  );
}
