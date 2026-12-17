import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
  BookOpen,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Hammer,
  Inbox,
  RefreshCw,
  Search,
  Send as SendIcon,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";

import {
  prowlarrApi,
  type ProwlarrGrab,
  type ProwlarrImportItem,
  type ProwlarrImportStatus,
  type ProwlarrRelease,
  type ProwlarrSettings,
  type ProwlarrTestResult,
  type ProwlarrView,
} from "../../api/prowlarr";
import { appsInstalled, listVolumes, volumeAllocatableBytes } from "../../api/ps5";
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Input,
  PageHeader,
  ProgressBar,
  Select,
  Textarea,
} from "../../components";
import { transferAddr } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { openLocalPath } from "../../lib/openLocalPath";
import { isMobile } from "../../lib/platform";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";
import { isTauriEnv } from "../../lib/tauriEnv";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { useConfirm, usePrompt } from "../../components/ConfirmDialog";
import {
  PLAYSTATION_CATEGORIES,
  categoryName,
  formatAge,
  formatSince,
  importKindLabel,
  importStatusTone,
  loadSearchPrefs,
  parentDir,
  parseCategoryIds,
  parseMinSeeders,
  releaseKey,
  saveSearchPrefs,
  sortReleases,
  type ReleaseSort,
} from "./prowlarrView";

/** How often the imports (and waiting grabs) are refreshed while the screen is open. */
const IMPORTS_POLL_MS = 5_000;
/** How many releases one search asks for. The engine sorts and returns up to 300. */
const SEARCH_LIMIT = 100;
/** Search choices (categories, indexers, sort) are remembered in this browser. */
const SEARCH_PREFS_KEY = "ps5upload.prowlarr.search.v4";

const EMPTY_IMPORTS: ProwlarrImportItem[] = [];

/** Prowlarr: search the indexers, grab a release into the download client, and watch the
 *  finished downloads come in for the PS5 (engine prowlarr/). */
export default function ProwlarrScreen() {
  const tr = useTr();
  const navigate = useNavigate();
  const consoleHost = useConnectionStore((s) => s.host);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const { prompt, dialog: promptDialog } = usePrompt();

  const [view, setView] = useState<ProwlarrView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showGuide, setShowGuide] = useState(true);
  const [showSettings, setShowSettings] = useState(true);
  const settingsShownOnce = useRef(false);
  const autoTested = useRef(false);
  const isPhone = isMobile();
  const isDesktop = isTauriEnv() && !isPhone;

  // Settings form (the API key is write-only: the engine only says whether one is saved).
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [watchFolder, setWatchFolder] = useState("");
  const [minSeeders, setMinSeeders] = useState("0");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  // Connection test.
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProwlarrTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  // Search. The chosen categories, indexers and sort order are remembered in this browser.
  const [initialPrefs] = useState(() => loadSearchPrefs(safeGetItem(SEARCH_PREFS_KEY)));
  const [query, setQuery] = useState("");
  const [selectedCategories, setSelectedCategories] = useState<number[]>(initialPrefs.categories);
  const [customCategoriesRaw, setCustomCategoriesRaw] = useState(
    initialPrefs.customCategories.join(", "),
  );
  const [selectedIndexers, setSelectedIndexers] = useState<number[]>(initialPrefs.indexers);
  const [sort, setSort] = useState<ReleaseSort>(initialPrefs.sort);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<{ releases: ProwlarrRelease[]; total: number } | null>(null);
  const [grabbing, setGrabbing] = useState<string | null>(null);
  const [grabNotice, setGrabNotice] = useState<string | null>(null);

  // Imports and waiting grabs.
  const [imports, setImports] = useState<ProwlarrImportItem[]>(EMPTY_IMPORTS);
  const [grabs, setGrabs] = useState<ProwlarrGrab[]>([]);
  const [scanning, setScanning] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const prevStatuses = useRef<Map<string, ProwlarrImportStatus>>(new Map());
  const firstLoad = useRef(true);

  // What the connected console has installed and how much room it has (best effort).
  const [installedTitleIds, setInstalledTitleIds] = useState<Set<string>>(new Set());
  const [consoleFree, setConsoleFree] = useState<number | null>(null);

  const applySettings = useCallback((settings: ProwlarrSettings) => {
    setUrl(settings.url);
    setWatchFolder(settings.watch_folder);
    setMinSeeders(String(settings.min_seeders));
    setApiKey("");
  }, []);

  const runTest = useCallback(async (unsaved?: { url?: string; api_key?: string }) => {
    setTesting(true);
    setTestError(null);
    try {
      const result = await prowlarrApi.test(unsaved);
      setTestResult(result);
      // Keep only indexer filters that still exist and are enabled.
      const enabled = new Set(result.indexers.filter((i) => i.enable).map((i) => i.id));
      setSelectedIndexers((current) => current.filter((id) => enabled.has(id)));
    } catch (e) {
      setTestResult(null);
      setTestError(humanizeCaught(e));
    } finally {
      setTesting(false);
    }
  }, []);

  /** Tells the user when a new package arrives or an import fails. */
  const announce = useCallback(
    (items: ProwlarrImportItem[]) => {
      const previous = prevStatuses.current;
      if (firstLoad.current) {
        firstLoad.current = false;
        prevStatuses.current = new Map(items.map((item) => [item.id, item.status]));
        return;
      }
      for (const item of items) {
        const before = previous.get(item.id);
        const label = item.package?.title || item.name;
        if (before === undefined && item.kind === "pkg" && item.status === "ready") {
          pushNotification(
            "success",
            tr("prowlarr_notif_new_pkg", { name: label }, "Package ready: {name}"),
            {
              body: tr(
                "prowlarr_notif_ready_body",
                undefined,
                "Ready to send to the PS5 from Upload & Install.",
              ),
              link: "/prowlarr",
            },
          );
        } else if (before !== undefined && before !== item.status && item.status === "failed") {
          pushNotification(
            "error",
            tr("prowlarr_notif_failed", { name: label }, "Import failed: {name}"),
            { body: item.error ?? "", link: "/prowlarr" },
          );
        }
      }
      prevStatuses.current = new Map(items.map((item) => [item.id, item.status]));
    },
    [tr],
  );

  const refreshImports = useCallback(
    async (showError = false) => {
      try {
        const data = await prowlarrApi.imports();
        setImports(data.items);
        setGrabs(data.grabs ?? []);
        announce(data.items);
        if (showError) setImportError(null);
      } catch (e) {
        if (showError) setImportError(humanizeCaught(e));
      }
    },
    [announce],
  );

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const loaded = await prowlarrApi.settings();
      setView(loaded);
      applySettings(loaded.settings);
      // Settings start folded once the connection is already set up.
      if (!settingsShownOnce.current) {
        settingsShownOnce.current = true;
        setShowSettings(!loaded.status.configured);
      }
      void refreshImports(false);
      if (loaded.status.configured && !autoTested.current) {
        autoTested.current = true;
        void runTest();
      }
    } catch (e) {
      setLoadError(humanizeCaught(e));
    } finally {
      setLoading(false);
    }
  }, [applySettings, refreshImports, runTest]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => {
      void refreshImports(false);
    }, IMPORTS_POLL_MS);
    return () => clearInterval(timer);
  }, [refreshImports]);

  const customCategories = useMemo(
    () => parseCategoryIds(customCategoriesRaw),
    [customCategoriesRaw],
  );
  const searchCategories = useMemo(
    () => [...new Set([...selectedCategories, ...customCategories])],
    [selectedCategories, customCategories],
  );

  useEffect(() => {
    safeSetItem(
      SEARCH_PREFS_KEY,
      saveSearchPrefs({
        categories: selectedCategories,
        indexers: selectedIndexers,
        customCategories,
        sort,
      }),
    );
  }, [selectedCategories, selectedIndexers, customCategories, sort]);

  const hasSavedKey = view?.settings.has_api_key ?? false;
  const configured = view?.status.configured ?? false;

  // The connected console: installed titles (for the "Installed" badge) and free space across
  // its volumes (for the size warning). Quietly skipped when it does not answer.
  const pkgKey = useMemo(
    () =>
      imports
        .filter((item) => item.kind === "pkg" && item.package?.title_id)
        .map((item) => `${item.id}:${item.package?.title_id}`)
        .join(","),
    [imports],
  );
  useEffect(() => {
    const host = (consoleHost ?? "").trim();
    if (!host) {
      setInstalledTitleIds(new Set());
      setConsoleFree(null);
      return;
    }
    let cancelled = false;
    const check = async () => {
      try {
        const installed = await appsInstalled(transferAddr(host));
        if (!cancelled) {
          setInstalledTitleIds(
            new Set((installed.titles ?? []).map((title) => title.titleId.toUpperCase())),
          );
        }
      } catch {
        if (!cancelled) setInstalledTitleIds(new Set());
      }
      try {
        const volumes = await listVolumes(transferAddr(host));
        if (!cancelled) {
          setConsoleFree(
            volumes.reduce((sum, volume) => sum + volumeAllocatableBytes(volume), 0),
          );
        }
      } catch {
        if (!cancelled) setConsoleFree(null);
      }
    };
    void check();
    const timer = setInterval(() => {
      void check();
    }, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [consoleHost, pkgKey]);

  const enabledIndexers = useMemo(
    () => (testResult?.indexers ?? []).filter((i) => i.enable),
    [testResult],
  );

  const shownReleases = useMemo(
    () => (results ? sortReleases(results.releases, sort) : []),
    [results, sort],
  );

  const save = useCallback(async () => {
    setSaveError(null);
    setSavedNotice(false);
    const seeders = parseMinSeeders(minSeeders);
    if (seeders === null) {
      setSaveError(
        tr(
          "prowlarr_min_seeders_invalid",
          undefined,
          "Minimum seeders must be a whole number from 0 to 1000.",
        ),
      );
      return;
    }
    setSaving(true);
    try {
      const updated = await prowlarrApi.setSettings({
        url,
        watch_folder: watchFolder,
        min_seeders: seeders,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      });
      setView(updated);
      applySettings(updated.settings);
      setSavedNotice(true);
      if (updated.status.configured) void runTest();
    } catch (e) {
      setSaveError(humanizeCaught(e));
    } finally {
      setSaving(false);
    }
  }, [apiKey, applySettings, minSeeders, runTest, url, watchFolder, tr]);

  const removeKey = useCallback(async () => {
    setSaveError(null);
    setSaving(true);
    try {
      const updated = await prowlarrApi.setSettings({ api_key: "" });
      setView(updated);
      applySettings(updated.settings);
      setTestResult(null);
      setTestError(null);
      setSavedNotice(true);
    } catch (e) {
      setSaveError(humanizeCaught(e));
    } finally {
      setSaving(false);
    }
  }, [applySettings]);

  const testNow = useCallback(() => {
    void runTest({ url, ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}) });
  }, [apiKey, runTest, url]);

  const toggleIndexer = useCallback((id: number) => {
    setSelectedIndexers((current) =>
      current.includes(id) ? current.filter((x) => x !== id) : [...current, id],
    );
  }, []);

  const search = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const q = query.trim();
      if (!q) return;
      setSearching(true);
      setSearchError(null);
      setGrabNotice(null);
      try {
        const response = await prowlarrApi.search({
          query: q,
          categories: searchCategories,
          indexers: selectedIndexers,
          limit: SEARCH_LIMIT,
        });
        setResults(response);
      } catch (e) {
        setResults(null);
        setSearchError(humanizeCaught(e));
      } finally {
        setSearching(false);
      }
    },
    [query, searchCategories, selectedIndexers],
  );

  const grab = useCallback(
    async (release: ProwlarrRelease) => {
      const key = releaseKey(release);
      setGrabbing(key);
      setSearchError(null);
      setGrabNotice(null);
      try {
        await prowlarrApi.grab(release);
        setGrabNotice(
          tr(
            "prowlarr_grab_sent",
            { title: release.title },
            "Sent “{title}” to Prowlarr's download client. It shows under Waiting for download until it finishes.",
          ),
        );
        void refreshImports(false);
      } catch (e) {
        setSearchError(humanizeCaught(e));
      } finally {
        setGrabbing(null);
      }
    },
    [refreshImports, tr],
  );

  const scanNow = useCallback(async () => {
    setScanning(true);
    setImportError(null);
    try {
      const data = await prowlarrApi.scan();
      setImports(data.items);
      setGrabs(data.grabs ?? []);
      announce(data.items);
    } catch (e) {
      setImportError(humanizeCaught(e));
    } finally {
      setScanning(false);
    }
  }, [announce]);

  /** Unprepares nothing by itself: ask for the password when retrying a failed archive. */
  const runImport = useCallback(
    async (item: ProwlarrImportItem, password?: string) => {
      setRunning(item.id);
      setImportError(null);
      try {
        await prowlarrApi.runImport(item.id, {
          ...(password && password.trim() ? { password: password.trim() } : {}),
        });
        await refreshImports(true);
      } catch (e) {
        setImportError(humanizeCaught(e));
      } finally {
        setRunning(null);
      }
    },
    [refreshImports],
  );

  const unpackArchive = useCallback(
    async (item: ProwlarrImportItem) => {
      if (item.status !== "failed") {
        await runImport(item);
        return;
      }
      const entered = await prompt({
        title: tr("prowlarr_rar_password_title", undefined, "RAR password"),
        message: tr(
          "prowlarr_rar_password_message",
          undefined,
          "If this archive is password-protected, type its password. Leave it empty if it has none.",
        ),
        placeholder: tr("prowlarr_rar_password_placeholder", undefined, "Password (optional)"),
        okLabel: tr("prowlarr_rar_password_ok", undefined, "Unpack"),
        password: true,
      });
      if (entered === null) return;
      await runImport(item, entered);
    },
    [prompt, runImport, tr],
  );

  const forgetImport = useCallback(
    async (item: ProwlarrImportItem, deleteFiles: boolean) => {
      if (deleteFiles) {
        const lines = [item.path];
        if (item.extracted_to) lines.push(item.extracted_to);
        const ok = await confirm({
          title: tr("prowlarr_delete_files_title", undefined, "Delete the import and its files?"),
          message: tr(
            "prowlarr_delete_files_message",
            undefined,
            "This removes the import from the list and deletes the files below from the watch folder. It cannot be undone, and a torrent that is still seeding will stop seeding.",
          ),
          details: lines,
          destructive: true,
          confirmLabel: tr("prowlarr_delete_files_ok", undefined, "Delete files"),
        });
        if (!ok) return;
      }
      setRemoving(item.id);
      setImportError(null);
      try {
        await prowlarrApi.removeImport(item.id, deleteFiles);
        await refreshImports(true);
      } catch (e) {
        setImportError(humanizeCaught(e));
      } finally {
        setRemoving(null);
      }
    },
    [confirm, refreshImports, tr],
  );

  const openFolder = useCallback(
    async (item: ProwlarrImportItem) => {
      const target = item.kind === "folder" ? item.path : parentDir(item.path);
      if (!(await openLocalPath(target))) {
        setImportError(
          tr("prowlarr_open_folder_failed", { path: target }, "Could not open the folder: {path}"),
        );
      }
    },
    [tr],
  );

  /** Hands a package, file, folder or archive to Upload & Install, ready to send. */
  const openInUploadAndInstall = useCallback(
    (item: ProwlarrImportItem) => {
      navigate("/send", {
        state: { sendPath: item.path, sendIsDir: item.kind === "folder" },
      });
    },
    [navigate],
  );

  /** Hands anything Workshop can start from to the Workshop screen. */
  const convertInWorkshop = useCallback(
    (item: ProwlarrImportItem) => {
      navigate("/workshop", { state: { source: item.path } });
    },
    [navigate],
  );

  const pkgKindLabel = (kind: string): string => {
    switch (kind) {
      case "base":
        return tr("prowlarr_pkg_base", undefined, "Base");
      case "patch":
        return tr("prowlarr_pkg_patch", undefined, "Update");
      case "dlc":
        return tr("prowlarr_pkg_dlc", undefined, "DLC");
      default:
        return kind;
    }
  };

  const statusLabel = (value: ProwlarrImportStatus): string => {
    switch (value) {
      case "ready":
        return tr("prowlarr_status_ready", undefined, "Ready");
      case "queued":
        return tr("prowlarr_status_queued", undefined, "Queued");
      case "done":
        return tr("prowlarr_status_done", undefined, "Done");
      case "failed":
        return tr("prowlarr_status_failed", undefined, "Failed");
      case "ignored":
        return tr("prowlarr_status_ignored", undefined, "Not sent");
      case "extracting":
        return tr("prowlarr_status_extracting", undefined, "Unpacking…");
      case "extracted":
        return tr("prowlarr_status_extracted", undefined, "Unpacked");
    }
  };

  const enabledClients = useMemo(
    () => (testResult?.download_clients ?? []).filter((c) => c.enable),
    [testResult],
  );
  const detectedCategories = useMemo(() => {
    const seen = new Set<string>();
    for (const client of enabledClients) {
      const category = (client.category ?? "").trim();
      if (category) seen.add(category);
    }
    return [...seen];
  }, [enabledClients]);
  const detectedCategory = detectedCategories.length === 1 ? detectedCategories[0] : null;
  const clientsSummary = enabledClients
    .map(
      (client) =>
        `${client.name} — ${client.category ?? tr("prowlarr_dc_no_category", undefined, "no category")}`,
    )
    .join(", ");
  const connectionSummary = testResult
    ? tr(
        "prowlarr_test_ok",
        {
          version: testResult.version,
          indexers: testResult.indexers.filter((i) => i.enable).length,
          clients: enabledClients.length,
        },
        "Connected to Prowlarr {version}: {indexers} enabled indexer(s), {clients} download client(s).",
      )
    : null;

  return (
    <div className="app-page flex flex-col gap-3">
      {confirmDialog}
      {promptDialog}
      <PageHeader
        icon={Search}
        title={tr("prowlarr_title", undefined, "Prowlarr")}
        description={tr(
          "prowlarr_description",
          undefined,
          "Search your Prowlarr indexers and bring finished downloads to the PS5.",
        )}
        loading={loading}
        right={
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RefreshCw size={14} />}
            onClick={() => void load()}
          >
            {tr("refresh", undefined, "Refresh")}
          </Button>
        }
      />

      {loadError && (
        <Callout tone="error" title={tr("prowlarr_load_failed", undefined, "Could not load the Prowlarr settings")}>
          <p>{loadError}</p>
        </Callout>
      )}

      {configured && !hasSavedKey && (
        <Callout tone="warn" title={tr("prowlarr_no_key", undefined, "Prowlarr needs an API key")}>
          <p>
            {tr(
              "prowlarr_no_key_body",
              undefined,
              "Enter the API key from Prowlarr › Settings › General in the settings below.",
            )}
          </p>
        </Callout>
      )}

      {testResult && testResult.warnings.length > 0 && (
        <Callout tone="warn" title={tr("prowlarr_warnings", undefined, "Check your Prowlarr setup")}>
          <ul className="list-disc space-y-1 ps-5 text-sm">
            {testResult.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Callout>
      )}

      {/* Search */}
      <Card
        title={tr("prowlarr_search_title", undefined, "Search releases")}
        icon={Search}
        right={
          results ? (
            <span className="text-xs text-[var(--color-muted)]">
              {tr("prowlarr_total", { total: results.total }, "{total} found")}
            </span>
          ) : undefined
        }
      >
        <ol className="mb-4 list-decimal space-y-1 ps-5 text-sm text-[var(--color-muted)]">
          <li>
            {tr(
              "prowlarr_search_help_1",
              undefined,
              "Type a game name (or part of a release name) below.",
            )}
          </li>
          <li>
            {tr(
              "prowlarr_search_help_2",
              undefined,
              "Keep the PlayStation categories on, or choose All categories; add a custom category id if a tracker files the game elsewhere.",
            )}
          </li>
          <li>
            {tr(
              "prowlarr_search_help_3",
              undefined,
              "Press Search, then Grab on the release you want. It is sent to Prowlarr's download client.",
            )}
          </li>
        </ol>
        <form onSubmit={(e) => void search(e)} className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <Input
              label={tr("prowlarr_query", undefined, "1. Game or release name")}
              placeholder={tr("prowlarr_query_placeholder", undefined, "e.g. Astro Bot, or a release name")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              leftIcon={<Search size={14} />}
            />
            <Button
              type="submit"
              variant="primary"
              loading={searching}
              disabled={!configured || !query.trim()}
              leftIcon={<Search size={14} />}
            >
              {tr("prowlarr_search_button", undefined, "Search")}
            </Button>
          </div>

          <div className="space-y-1">
            <p className="text-xs font-medium text-[var(--color-muted)]">
              {tr("prowlarr_categories", undefined, "2. Categories")}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-pressed={selectedCategories.length > 0}
                onClick={() => setSelectedCategories([...PLAYSTATION_CATEGORIES])}
                className={`max-w-full rounded-full border px-3 py-1 text-start text-xs leading-snug font-medium break-words whitespace-normal transition-colors ${
                  selectedCategories.length > 0
                    ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
                    : "border-[var(--color-border-strong)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                {tr("prowlarr_cat_playstation", undefined, "PlayStation (PS3 / PS4 / PS5)")}
              </button>
              <button
                type="button"
                aria-pressed={selectedCategories.length === 0 && customCategories.length === 0}
                onClick={() => {
                  setSelectedCategories([]);
                  setCustomCategoriesRaw("");
                }}
                className={`max-w-full rounded-full border px-3 py-1 text-start text-xs leading-snug font-medium break-words whitespace-normal transition-colors ${
                  selectedCategories.length === 0 && customCategories.length === 0
                    ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
                    : "border-[var(--color-border-strong)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                {tr("prowlarr_cat_all", undefined, "All categories")}
              </button>
            </div>
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "prowlarr_categories_hint",
                undefined,
                "Prowlarr has no separate PS5 category: PlayStation releases are filed under Console, Console/PS3 (many trackers put PS5 releases here too) and Console/PS4, so PlayStation searches all three at once. All categories searches everything, including films, music and books.",
              )}
            </p>
            <Input
              label={tr("prowlarr_custom_categories", undefined, "Custom category IDs (optional)")}
              placeholder="e.g. 100018, 2000"
              value={customCategoriesRaw}
              onChange={(e) => setCustomCategoriesRaw(e.target.value)}
              hint={tr(
                "prowlarr_custom_categories_hint",
                undefined,
                "Comma-separated Newznab category ids, added to the choice above. Some trackers file console releases under their own ids shown in the search results or in Prowlarr.",
              )}
            />
          </div>

          {enabledIndexers.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-[var(--color-muted)]">
                {tr("prowlarr_indexers", undefined, "Indexers (optional)")}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                {enabledIndexers.map((indexer) => {
                  const active = selectedIndexers.includes(indexer.id);
                  return (
                    <button
                      key={indexer.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleIndexer(indexer.id)}
                      className={`max-w-full rounded-full border px-3 py-1 text-start text-xs leading-snug font-medium break-words whitespace-normal transition-colors ${
                        active
                          ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
                          : "border-[var(--color-border-strong)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      }`}
                    >
                      {indexer.name}
                    </button>
                  );
                })}
              </div>
              {selectedIndexers.length === 0 && (
                <p className="text-xs text-[var(--color-muted)]">
                  {tr("prowlarr_indexers_all", undefined, "No indexer chosen: all enabled indexers are searched.")}
                </p>
              )}
            </div>
          )}

          {searchError && (
            <Callout tone="error" title={tr("prowlarr_search_failed", undefined, "The search did not work")}>
              <p>{searchError}</p>
            </Callout>
          )}
          {grabNotice && (
            <Callout tone="success" title={tr("prowlarr_grab_title", undefined, "Grab sent")}>
              <p>{grabNotice}</p>
            </Callout>
          )}
        </form>

        <div className="mt-5">
          {!results && !searching && (
            <EmptyState
              icon={Search}
              title={tr("prowlarr_no_search", undefined, "Search your indexers")}
              message={
                configured
                  ? tr(
                      "prowlarr_no_search_body",
                      undefined,
                      "Type a game name above, press Search, and pick a result with Grab.",
                    )
                  : tr(
                      "prowlarr_not_configured",
                      undefined,
                      "Set the Prowlarr URL and API key in the settings below first.",
                    )
              }
            />
          )}
          {searching && (
            <p className="py-6 text-center text-sm text-[var(--color-muted)]">
              {tr("prowlarr_searching", undefined, "Searching your indexers…")}
            </p>
          )}
          {results && !searching && results.releases.length === 0 && (
            <EmptyState
              icon={Search}
              title={tr("prowlarr_no_results", undefined, "Nothing found")}
              message={tr(
                "prowlarr_no_results_body",
                undefined,
                "Try a shorter name, a category the game may be filed under, or lower the minimum seeders in the settings.",
              )}
            />
          )}
          {results && results.releases.length > 0 && !searching && (
            <>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-[var(--color-muted)]">
                  {tr(
                    "prowlarr_showing",
                    { shown: shownReleases.length, total: results.total },
                    "Showing {shown} of {total}",
                  )}
                </p>
                <div className="w-48">
                  <Select
                    aria-label={tr("prowlarr_sort", undefined, "Sort results")}
                    value={sort}
                    onChange={(e) => setSort(e.target.value as ReleaseSort)}
                    options={[
                      { value: "date", label: tr("prowlarr_sort_date", undefined, "Newest first") },
                      { value: "seeders", label: tr("prowlarr_sort_seeders", undefined, "Seeders") },
                      { value: "size", label: tr("prowlarr_sort_size", undefined, "Largest first") },
                      { value: "title", label: tr("prowlarr_sort_title", undefined, "Title A–Z") },
                      { value: "indexer", label: tr("prowlarr_sort_indexer", undefined, "Indexer") },
                    ]}
                  />
                </div>
              </div>
              {/* About ten releases at a time; the rest scroll inside the card. The gutter
                  keeps the scrollbar in its own lane so the Grab buttons never sit under it. */}
              <div className="max-h-[44rem] overflow-y-auto pe-4 [scrollbar-gutter:stable]">
                <ul className="divide-y divide-[var(--color-border)]">
                  {shownReleases.map((release) => {
                    const key = releaseKey(release);
                    const busy = grabbing === key;
                    const cats = categoryName(release.categories);
                    const age = formatAge(release.publish_date);
                    return (
                      <li
                        key={key}
                        className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 space-y-1">
                          <p className="font-medium break-words">{release.title}</p>
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--color-muted)]">
                            <Badge tone="neutral" size="sm">
                              {release.indexer || tr("prowlarr_unknown_indexer", undefined, "Indexer")}
                            </Badge>
                            {release.protocol && release.protocol !== "torrent" && (
                              <Badge tone="neutral" size="sm">
                                {release.protocol}
                              </Badge>
                            )}
                            {cats && <span>{cats}</span>}
                            <span>{formatBytes(release.size)}</span>
                            {release.seeders !== null && (
                              <span>
                                {tr("prowlarr_seeders", { count: release.seeders }, "{count} seeders")}
                              </span>
                            )}
                            {release.leechers !== null && release.leechers > 0 && (
                              <span>
                                {tr("prowlarr_leechers", { count: release.leechers }, "{count} leechers")}
                              </span>
                            )}
                            {age && <span>{tr("prowlarr_age", { age }, "{age} ago")}</span>}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {release.info_url && (
                            <a
                              href={release.info_url}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="inline-flex h-9 w-9 items-center justify-center rounded-full text-[var(--color-muted)] hover:text-[var(--color-text)]"
                              aria-label={tr("prowlarr_open_details", undefined, "Open the release page")}
                              title={tr("prowlarr_open_details", undefined, "Open the release page")}
                            >
                              <ExternalLink size={14} />
                            </a>
                          )}
                          <Button
                            variant="primary"
                            size="sm"
                            loading={busy}
                            disabled={grabbing !== null}
                            leftIcon={<Download size={14} />}
                            onClick={() => void grab(release)}
                          >
                            {tr("prowlarr_grab", undefined, "Grab")}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </>
          )}
        </div>
      </Card>

      {/* Imports */}
      <Card
        title={tr("prowlarr_imports_title", undefined, "Imports")}
        icon={Inbox}
        right={
          <Button
            variant="secondary"
            size="sm"
            loading={scanning}
            leftIcon={<RefreshCw size={14} />}
            onClick={() => void scanNow()}
          >
            {tr("prowlarr_scan_now", undefined, "Scan now")}
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "prowlarr_imports_help",
              undefined,
              "Grabbed releases show under Waiting for download first. When a download finishes in the watch folder it appears here: press Upload & Install to send a package, file or folder to the PS5 with all its options, or Workshop to convert it. Archives wait until you press Unpack (or open one in Workshop).",
            )}
          </p>

          {isPhone && (
            <Callout tone="info" title={tr("prowlarr_phone_title", undefined, "On a phone or tablet")}>
              <p>
                {tr(
                  "prowlarr_phone_body",
                  undefined,
                  "The watch folder must be a folder this device can read (for example one synced to it). If Prowlarr and your download client run on a NAS or PC, that watch folder is not visible here, so imports cannot appear automatically; searching, grabbing and the waiting list still work. RAR archives cannot be unpacked on a phone: use .zip, .7z or .tar archives, or run PS5Upload on a computer.",
                )}
              </p>
            </Callout>
          )}

          {view?.status.watching && !view.status.folder_exists && (
            <Callout tone="info" title={tr("prowlarr_folder_missing", undefined, "The watch folder does not exist yet")}>
              <p>
                {tr(
                  "prowlarr_folder_missing_body",
                  { path: view.settings.watch_folder },
                  "It will be created at the first grab into the category. Checked folder: {path}",
                )}
              </p>
            </Callout>
          )}

          {grabs.length > 0 && (
            <div className="rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
              <div className="mb-1 flex items-center gap-2 text-sm font-medium">
                <Clock size={14} className="text-[var(--color-accent-bright)]" />
                {tr("prowlarr_waiting_title", undefined, "Waiting for download")}
              </div>
              <p className="mb-2 text-xs text-[var(--color-muted)]">
                {tr(
                  "prowlarr_waiting_help",
                  undefined,
                  "Prowlarr sent these to your download client. A download shows under Imports below as soon as it finishes in the watch folder; progress is in your download client.",
                )}
              </p>
              <ul className="divide-y divide-[var(--color-border)]">
                {grabs.map((grab) => (
                  <li
                    key={grab.id}
                    className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <p className="break-words text-sm">{grab.title}</p>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--color-muted)]">
                      {grab.indexer && (
                        <Badge tone="neutral" size="sm">
                          {grab.indexer}
                        </Badge>
                      )}
                      {grab.size > 0 && <span>{formatBytes(grab.size)}</span>}
                      <span>
                        {tr("prowlarr_sent_ago", { when: formatSince(grab.grabbed_ms) }, "Sent {when}")}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {importError && (
            <Callout tone="error" title={tr("prowlarr_import_failed", undefined, "The import action did not work")}>
              <p>{importError}</p>
            </Callout>
          )}

          {imports.length === 0 ? (
            <EmptyState
              icon={Inbox}
              title={tr("prowlarr_no_imports", undefined, "No imports yet")}
              message={tr(
                "prowlarr_no_imports_body",
                undefined,
                "Grab a release under Search, or put a file into the watch folder. When the download finishes it shows up here automatically.",
              )}
            />
          ) : (
            <ul className="divide-y divide-[var(--color-border)]">
              {imports.map((item) => {
                const displayName = item.package?.title || item.name;
                const releaseName = item.group && item.group !== item.name ? item.group : "";
                const titleId = item.package?.title_id?.toUpperCase() ?? "";
                const installed = titleId !== "" && installedTitleIds.has(titleId);
                const tooBig =
                  item.kind === "pkg" &&
                  consoleFree !== null &&
                  item.size > 0 &&
                  item.size > consoleFree;
                const busy = running === item.id || removing === item.id;
                const canRemove = item.status !== "extracting";
                const unpackProgress =
                  item.status === "extracting" && item.progress_total && item.progress_total > 0
                    ? Math.min(1, (item.progress_done ?? 0) / item.progress_total)
                    : null;
                const unpackPercent =
                  unpackProgress !== null ? Math.min(100, Math.round(unpackProgress * 100)) : null;
                const showWorkshop =
                  item.status === "ready" ||
                  item.status === "ignored" ||
                  item.status === "failed" ||
                  item.status === "extracted";
                return (
                  <li
                    key={item.id}
                    className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={importStatusTone(item.status)} size="sm">
                          {statusLabel(item.status)}
                        </Badge>
                        <Badge tone="neutral" size="sm">
                          {importKindLabel(item.kind)}
                        </Badge>
                        {item.package?.platform && (
                          <Badge
                            tone={
                              item.package.platform === "ps5"
                                ? "ps5"
                                : item.package.platform === "ps4"
                                  ? "ps4"
                                  : "neutral"
                            }
                            size="sm"
                          >
                            {item.package.platform.toUpperCase()}
                          </Badge>
                        )}
                        {item.package?.kind && (
                          <Badge tone="neutral" size="sm">
                            {pkgKindLabel(item.package.kind)}
                          </Badge>
                        )}
                        {installed && (
                          <Badge tone="good" size="sm" icon={CheckCircle2}>
                            {tr("prowlarr_installed_badge", undefined, "Installed on PS5")}
                          </Badge>
                        )}
                        {tooBig && (
                          <Badge tone="warn" size="sm">
                            {tr("prowlarr_no_space_badge", undefined, "Not enough free space")}
                          </Badge>
                        )}
                        <p className="font-medium break-words">{displayName}</p>
                      </div>
                      {(item.package?.title_id || item.package?.app_ver || releaseName || item.size > 0) && (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-muted)]">
                          {item.package?.title_id && (
                            <span className="font-mono">{item.package.title_id}</span>
                          )}
                          {item.package?.app_ver && (
                            <span>
                              {tr("prowlarr_pkg_version", { version: item.package.app_ver }, "v{version}")}
                            </span>
                          )}
                          {releaseName && <span>{releaseName}</span>}
                          <span>{formatBytes(item.size)}</span>
                        </div>
                      )}
                      <p className="break-all font-mono text-[11px] text-[var(--color-muted)]">{item.path}</p>
                      {item.status === "extracting" && (
                        <div className="max-w-md space-y-1">
                          <ProgressBar
                            value={unpackProgress}
                            size="sm"
                            label={tr("prowlarr_unpacking_label", undefined, "Unpacking the archive")}
                          />
                          <p className="text-xs text-[var(--color-muted)]">
                            {unpackPercent !== null && item.progress_total
                              ? tr(
                                  "prowlarr_unpacking_progress",
                                  {
                                    percent: unpackPercent,
                                    done: formatBytes(item.progress_done ?? 0),
                                    total: formatBytes(item.progress_total),
                                  },
                                  "Unpacking… {percent}% ({done} of {total})",
                                )
                              : tr("prowlarr_unpacking", undefined, "Unpacking…")}
                          </p>
                        </div>
                      )}
                      {item.error && <p className="text-xs text-[var(--color-danger)]">{item.error}</p>}
                      {item.kind === "archive" && item.status === "ready" && (
                        <p className="text-xs text-[var(--color-muted)]">
                          {tr(
                            "prowlarr_archive_note",
                            undefined,
                            "Archives are not unpacked automatically. Press Unpack to unpack it here, or open it in Workshop.",
                          )}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      {item.kind === "archive" && item.status === "ready" && (
                        <Button
                          variant="primary"
                          size="sm"
                          loading={busy}
                          disabled={running !== null || removing !== null}
                          leftIcon={<FolderOpen size={14} />}
                          title={tr(
                            "prowlarr_unpack_title",
                            undefined,
                            "Unpack the archive into the watch folder so its packages and folders can be sent",
                          )}
                          onClick={() => void unpackArchive(item)}
                        >
                          {tr("prowlarr_unpack", undefined, "Unpack")}
                        </Button>
                      )}
                      {item.kind === "archive" && item.status === "failed" && (
                        <Button
                          variant="primary"
                          size="sm"
                          loading={busy}
                          disabled={running !== null || removing !== null}
                          leftIcon={<RefreshCw size={14} />}
                          title={tr(
                            "prowlarr_unpack_retry_title",
                            undefined,
                            "Try unpacking the archive again (asks for a password if it has one)",
                          )}
                          onClick={() => void unpackArchive(item)}
                        >
                          {tr("prowlarr_retry", undefined, "Retry")}
                        </Button>
                      )}
                      {item.kind !== "archive" && item.status !== "extracting" && (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          leftIcon={<SendIcon size={14} />}
                          title={tr(
                            "prowlarr_upload_install_title",
                            undefined,
                            "Open in Upload & Install, ready to send to the PS5",
                          )}
                          onClick={() => openInUploadAndInstall(item)}
                        >
                          {tr("prowlarr_upload_install", undefined, "Upload & Install")}
                        </Button>
                      )}
                      {item.kind === "archive" && item.status === "extracted" && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy}
                          leftIcon={<SendIcon size={14} />}
                          title={tr(
                            "prowlarr_upload_install_archive_title",
                            undefined,
                            "Open the archive in Upload & Install instead of using what was unpacked",
                          )}
                          onClick={() => openInUploadAndInstall(item)}
                        >
                          {tr("prowlarr_upload_install", undefined, "Upload & Install")}
                        </Button>
                      )}
                      {showWorkshop && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy}
                          leftIcon={<Hammer size={14} />}
                          title={tr(
                            "prowlarr_workshop_title",
                            undefined,
                            "Open in Workshop to convert it (package, image, folder or backport)",
                          )}
                          onClick={() => convertInWorkshop(item)}
                        >
                          {tr("prowlarr_workshop", undefined, "Workshop")}
                        </Button>
                      )}
                      {isDesktop && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          leftIcon={<FolderOpen size={14} />}
                          title={tr("prowlarr_open_folder", undefined, "Open the folder")}
                          aria-label={tr("prowlarr_open_folder", undefined, "Open the folder")}
                          onClick={() => void openFolder(item)}
                        />
                      )}
                      {canRemove && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            leftIcon={<X size={14} />}
                            title={tr(
                              "prowlarr_forget_title",
                              undefined,
                              "Remove from the list (the files stay)",
                            )}
                            aria-label={tr("prowlarr_forget_title", undefined, "Remove from the list (the files stay)")}
                            onClick={() => void forgetImport(item, false)}
                          />
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            leftIcon={<Trash2 size={14} />}
                            title={tr(
                              "prowlarr_delete_files",
                              undefined,
                              "Remove from the list and delete the files",
                            )}
                            aria-label={tr(
                              "prowlarr_delete_files",
                              undefined,
                              "Remove from the list and delete the files",
                            )}
                            onClick={() => void forgetImport(item, true)}
                          />
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Card>

      {/* Settings */}
      <Card
        title={tr("prowlarr_settings_title", undefined, "Connection & settings")}
        icon={SlidersHorizontal}
        right={
          <Button
            variant="ghost"
            size="sm"
            leftIcon={showSettings ? <EyeOff size={14} /> : <Eye size={14} />}
            onClick={() => setShowSettings((v) => !v)}
          >
            {showSettings
              ? tr("prowlarr_settings_hide", undefined, "Hide settings")
              : tr("prowlarr_settings_show", undefined, "Show settings")}
          </Button>
        }
      >
        {showSettings && (
          <>
            <p className="mb-4 text-sm text-[var(--color-muted)]">
              {tr(
                "prowlarr_settings_help",
                undefined,
                "Fill this in once: Prowlarr URL, API key and the watch folders, then press Save and Test connection. The test tells you which category Prowlarr saves grabs into.",
              )}
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
              className="space-y-4"
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <Input
                  label={tr("prowlarr_url", undefined, "Prowlarr URL")}
                  placeholder="http://127.0.0.1:9696"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  hint={tr(
                    "prowlarr_url_hint",
                    undefined,
                    "The address you open Prowlarr at, with http:// or https://. The engine must be able to reach it.",
                  )}
                />
                <Input
                  label={tr("prowlarr_api_key", undefined, "API key")}
                  type="password"
                  autoComplete="off"
                  placeholder={
                    hasSavedKey
                      ? tr("prowlarr_api_key_saved", undefined, "Saved — type a new one to replace it")
                      : tr("prowlarr_api_key_placeholder", undefined, "From Prowlarr › Settings › General")
                  }
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  hint={tr("prowlarr_api_key_hint", undefined, "Kept sealed on this computer and never shown again.")}
                />
                <Textarea
                  label={tr("prowlarr_watch_folder", undefined, "Watch folders on this computer (one per line)")}
                  rows={2}
                  placeholder={tr(
                    "prowlarr_watch_folder_placeholder",
                    undefined,
                    "e.g. C:\\Users\\you\\Downloads\\prowlarr or /downloads/prowlarr",
                  )}
                  value={watchFolder}
                  onChange={(e) => setWatchFolder(e.target.value)}
                  hint={
                    detectedCategory
                      ? tr(
                          "prowlarr_watch_folder_hint_cat",
                          { category: detectedCategory },
                          "Prowlarr saves grabs into category “{category}”. Put that category's save folder on this computer here (one folder per line; in Docker: the path inside the engine container). Add a second line for another category or a Usenet client's folder.",
                        )
                      : tr(
                          "prowlarr_watch_folder_hint",
                          undefined,
                          "Where the download client saves grabs on this computer, one folder per line (qBittorrent: the category's save path; e.g. C:\\Users\\you\\Downloads\\prowlarr on Windows). Test the connection to see which category Prowlarr uses.",
                        )
                  }
                />
                <Input
                  label={tr("prowlarr_min_seeders", undefined, "Minimum seeders")}
                  type="number"
                  min={0}
                  max={1000}
                  step={1}
                  value={minSeeders}
                  onChange={(e) => setMinSeeders(e.target.value)}
                  hint={tr("prowlarr_min_seeders_hint", undefined, "Search results with fewer seeders are hidden; 0 keeps all.")}
                />
              </div>

              {saveError && (
                <Callout tone="error" title={tr("prowlarr_save_failed", undefined, "The settings were not saved")}>
                  <p>{saveError}</p>
                </Callout>
              )}
              {savedNotice && !saveError && (
                <Callout tone="success" title={tr("prowlarr_saved", undefined, "Settings saved")} />
              )}
              {testError && (
                <Callout tone="error" title={tr("prowlarr_test_failed", undefined, "Could not reach Prowlarr")}>
                  <p>{testError}</p>
                </Callout>
              )}
              {connectionSummary && !testError && (
                <Callout tone="success" title={tr("prowlarr_test_title", undefined, "Connection OK")}>
                  <p>{connectionSummary}</p>
                  {clientsSummary && (
                    <p className="mt-1 text-xs">
                      {tr("prowlarr_download_clients", { clients: clientsSummary }, "Download clients: {clients}")}
                    </p>
                  )}
                </Callout>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" variant="primary" loading={saving} leftIcon={<Download size={14} />}>
                  {tr("prowlarr_save", undefined, "Save")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  loading={testing}
                  leftIcon={<RefreshCw size={14} />}
                  onClick={testNow}
                >
                  {tr("prowlarr_test", undefined, "Test connection")}
                </Button>
                {hasSavedKey && (
                  <Button type="button" variant="ghost" disabled={saving} onClick={() => void removeKey()}>
                    {tr("prowlarr_remove_key", undefined, "Remove saved API key")}
                  </Button>
                )}
              </div>
            </form>
          </>
        )}
      </Card>

      {/* Beginner guide */}
      <Card
        title={tr("prowlarr_guide_title", undefined, "How to set it up")}
        icon={BookOpen}
        right={
          <Button
            variant="ghost"
            size="sm"
            leftIcon={showGuide ? <EyeOff size={14} /> : <Eye size={14} />}
            onClick={() => setShowGuide((v) => !v)}
          >
            {showGuide
              ? tr("prowlarr_guide_hide", undefined, "Hide guide")
              : tr("prowlarr_guide_show", undefined, "Show guide")}
          </Button>
        }
      >
        {showGuide && (
          <>
            <ol className="list-decimal space-y-2 ps-5 text-sm leading-relaxed">
              <li>
                {tr(
                  "prowlarr_guide_step1",
                  undefined,
                  "In Prowlarr open Settings › Download Clients and look at the client Prowlarr grabs with (for example qBittorrent). Note its Category; Prowlarr's default is “prowlarr”.",
                )}
              </li>
              <li>
                {tr(
                  "prowlarr_guide_step2",
                  undefined,
                  "In that download client (e.g. qBittorrent) make sure the same category exists and note its save folder. qBittorrent saves a category into its default save folder plus the category's save path: category “prowlarr” with save path “prowlarr” under /downloads/torrents becomes /downloads/torrents/prowlarr on Linux/macOS, or e.g. C:\\Users\\you\\Downloads\\torrents\\prowlarr on Windows.",
                )}
              </li>
              <li>
                {tr(
                  "prowlarr_guide_step3",
                  undefined,
                  "Below, enter the Prowlarr URL and API key (Prowlarr › Settings › General), set Watch folders to that category's save folder as seen by the computer running PS5Upload, press Save, then Test connection. The test shows which client and category Prowlarr uses. PS5Upload installed on the same Windows PC as Prowlarr and qBittorrent uses the normal Windows path (e.g. C:\\Users\\you\\Downloads\\torrents\\prowlarr). Only when the engine runs in Docker on a NAS or mini PC do you use the path inside the engine container (e.g. /storage/downloads/torrents/prowlarr).",
                )}
              </li>
              <li>
                {tr(
                  "prowlarr_guide_step4",
                  undefined,
                  "Search for a game and press Grab on a release. Prowlarr sends it to the download client; it shows under Waiting for download until the download finishes.",
                )}
              </li>
              <li>
                {tr(
                  "prowlarr_guide_step5",
                  undefined,
                  "Finished downloads show under Imports. Press Upload & Install on a package, file or folder to open the Upload & Install screen ready to send it to the PS5, or Workshop to convert it. An archive waits until you press its Unpack button (progress shows on the row), or you can open the archive in Workshop or Upload & Install directly.",
                )}
              </li>
            </ol>
            <div className="mt-4 space-y-2 border-t border-[var(--color-border)] pt-3">
              <p className="text-sm font-medium">
                {tr("prowlarr_limits_title", undefined, "Good to know & limitations")}
              </p>
              <ul className="list-disc space-y-1.5 ps-5 text-xs leading-relaxed text-[var(--color-muted)]">
                <li>
                  {tr(
                    "prowlarr_limit_progress",
                    undefined,
                    "Download progress is not shown here: the engine never signs in to your download client. The Waiting for download list shows what was grabbed; open qBittorrent, SABnzbd or your client for the percentage. Unpacking an archive does show its own progress under Imports.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_client",
                    undefined,
                    "Prowlarr decides the download client and its category. Test connection shows which client and category it uses; the watch folder must be that category's save folder.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_remote",
                    undefined,
                    "A watch folder must be readable by the computer (or phone) running the engine. A folder on a NAS is not visible unless the engine runs on that NAS (Docker) or the folder is mounted or synced locally.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_docker",
                    undefined,
                    "Engine in Docker: enter paths as the container sees them (e.g. /storage/downloads/torrents/prowlarr), not the path on your desktop.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_files",
                    undefined,
                    "Imports never install or upload by themselves: packages, files and folders go through Upload & Install, where you pick the destination and options, and nothing is deleted unless you press Delete files (which stops a torrent's seeding).",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_extracted",
                    undefined,
                    "Unpacking an archive puts a copy in a hidden .extracted folder inside the watch folder, so it needs roughly that much free space again until you delete the import with its files or remove the folder yourself.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_archives",
                    undefined,
                    "A password-protected RAR is unpacked when you press Unpack or Retry and type its password; ZIP/7z passwords and split .7z.001 archives are not supported.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_phone",
                    undefined,
                    "Android/iOS: searching, grabbing and the waiting list work, but RAR archives cannot be unpacked on a phone and the watch folder must be a folder the phone can read. For a NAS setup use the Docker web UI in the phone's browser.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_nzb",
                    undefined,
                    "Usenet (NZB) works through Prowlarr's Usenet client: set the watch folder to that client's completed-downloads folder for the category. If the client unpacks archives itself, only the finished result is imported.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_console",
                    undefined,
                    "Installed on PS5 and free-space badges read the connected console when it answers; if the console is unreachable they are simply left out.",
                  )}
                </li>
              </ul>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
