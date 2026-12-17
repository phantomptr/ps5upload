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
  FolderPlus,
  Hammer,
  HardDrive,
  Inbox,
  Plus,
  RefreshCw,
  Search,
  Send as SendIcon,
  Server,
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
  Select,
} from "../../components";
import { remoteApi, type Connection } from "../../api/remote";
import { fetchLocalFolders, type LocalFolder } from "../../api/meshDrive";
import { pickPath } from "../../lib/pickPath";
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
import { useConfirm } from "../../components/ConfirmDialog";
import {
  PLAYSTATION_CATEGORIES,
  categoryName,
  formatAge,
  formatSince,
  importKindLabel,
  importStatusTone,
  joinWatchFolders,
  loadSearchPrefs,
  parentDir,
  parseCategoryIds,
  parseMinSeeders,
  parseWatchFolders,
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

  const [view, setView] = useState<ProwlarrView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showGuide, setShowGuide] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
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
  const [watchSaving, setWatchSaving] = useState(false);
  const [watchError, setWatchError] = useState<string | null>(null);
  const watchSaveSeq = useRef(0);
  const [servers, setServers] = useState<Connection[]>([]);
  const [meshFolders, setMeshFolders] = useState<LocalFolder[]>([]);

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

  const watchFolders = useMemo(() => parseWatchFolders(watchFolder), [watchFolder]);
  useEffect(() => {
    if (!showSettings) return;
    remoteApi
      .list()
      .then(setServers)
      .catch(() => setServers([]));
    fetchLocalFolders()
      .then(setMeshFolders)
      .catch(() => setMeshFolders([]));
  }, [showSettings]);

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

  /** Watch folders apply as soon as they are added or removed: no Save click needed. */
  const persistWatchFolders = useCallback(
    async (list: string[]) => {
      const normalized = joinWatchFolders(list);
      const seq = ++watchSaveSeq.current;
      setWatchSaving(true);
      setWatchError(null);
      try {
        const updated = await prowlarrApi.setSettings({ watch_folder: normalized });
        if (seq !== watchSaveSeq.current) return;
        setView(updated);
        setWatchFolder(normalized);
        void refreshImports(false);
      } catch (e) {
        if (seq === watchSaveSeq.current) setWatchError(humanizeCaught(e));
      } finally {
        if (seq === watchSaveSeq.current) setWatchSaving(false);
      }
    },
    [refreshImports],
  );

  const addWatchFolder = useCallback(
    (path: string | null | undefined) => {
      if (!path) return;
      const current = parseWatchFolders(watchFolder);
      if (current.includes(path)) return;
      const list = [...current, path];
      setWatchFolder(joinWatchFolders(list));
      void persistWatchFolders(list);
    },
    [persistWatchFolders, watchFolder],
  );

  const removeWatchFolder = useCallback(
    (folder: string) => {
      const list = parseWatchFolders(watchFolder).filter((f) => f !== folder);
      setWatchFolder(joinWatchFolders(list));
      void persistWatchFolders(list);
    },
    [persistWatchFolders, watchFolder],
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

  const pickLocalWatchFolder = useCallback(async () => {
    const path = await pickPath({
      mode: "folder",
      title: tr(
        "prowlarr_watch_pick_title",
        undefined,
        "Choose the download client's category folder",
      ),
      purpose: "settings",
    });
    addWatchFolder(path);
  }, [addWatchFolder, tr]);

  const pickServerWatchFolder = useCallback(
    async (connection: Connection) => {
      const path = await pickPath({
        mode: "folder",
        title: tr(
          "prowlarr_watch_pick_server_title",
          { name: connection.name },
          "Choose the watch folder on {name}",
        ),
        source: { connectionId: connection.id },
      });
      addWatchFolder(path);
    },
    [addWatchFolder, tr],
  );

  const shownFolder = useCallback(
    (folder: string) => {
      const match = /^remote:\/\/([^/]+)(\/.*)?$/.exec(folder);
      if (!match) return folder;
      const name = servers.find((c) => c.id === match[1])?.name ?? match[1];
      return `${name} · ${match[2] ?? "/"}`;
    },
    [servers],
  );

  const save = useCallback(async () => {
    setSaveError(null);
    setSavedNotice(false);
    setWatchError(null);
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
        watch_folder: joinWatchFolders(watchFolders),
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
  }, [apiKey, applySettings, minSeeders, runTest, url, watchFolders, tr]);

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

  const clearSearch = useCallback(() => {
    setQuery("");
    setResults(null);
    setSearchError(null);
    setGrabNotice(null);
  }, []);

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

  const forgetImport = useCallback(
    async (item: ProwlarrImportItem, deleteFiles: boolean) => {
      const ok = deleteFiles
        ? await confirm({
            title: tr("prowlarr_delete_files_title", undefined, "Delete the import and its files?"),
            message: tr(
              "prowlarr_delete_files_message",
              undefined,
              "This removes the import from the list and deletes the files below from the watch folder. It cannot be undone, and a torrent that is still seeding will stop seeding.",
            ),
            details: [item.path],
            destructive: true,
            confirmLabel: tr("prowlarr_delete_files_ok", undefined, "Delete files"),
          })
        : await confirm({
            title: tr("prowlarr_forget_confirm_title", undefined, "Remove from the list?"),
            message: tr(
              "prowlarr_forget_confirm_message",
              undefined,
              "This only removes the import from the list. The files stay where they are in the watch folder.",
            ),
            details: [item.path],
            confirmLabel: tr("prowlarr_forget_confirm_ok", undefined, "Remove from list"),
          });
      if (!ok) return;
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
  const indexerClientsSummary = (testResult?.indexers ?? [])
    .filter((indexer) => indexer.enable)
    .map((indexer) => {
      const pinned = (indexer.download_client_id ?? 0) > 0
        ? enabledClients.find((client) => client.id === indexer.download_client_id)
        : undefined;
      const client =
        (indexer.download_client_id ?? 0) > 0
          ? pinned?.name ?? tr("prowlarr_dc_missing", undefined, "unavailable client")
          : tr("prowlarr_dc_default", undefined, "Prowlarr's default");
      return `${indexer.name} → ${client}`;
    })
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
            {(query.trim() !== "" || results !== null || searchError !== null) && (
              <Button
                type="button"
                variant="secondary"
                disabled={searching}
                leftIcon={<X size={14} />}
                title={tr(
                  "prowlarr_clear_title",
                  undefined,
                  "Clear the search text and results",
                )}
                onClick={clearSearch}
              >
                {tr("prowlarr_clear", undefined, "Clear")}
              </Button>
            )}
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
                "Prowlarr has no separate PS5 category: PlayStation releases are filed under Console/PS3 (many trackers put PS5 releases here too) and Console/PS4, so PlayStation searches both. It skips the Console root, which on some trackers also brings Xbox, PSP, Wii and DS releases. All categories searches everything, including films, music and books.",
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
              "Grabbed releases show under Waiting for download first. When a download finishes in the watch folder, only PS5/PS4 content is listed here: .pkg/.fpkg packages, game folders and images, and archives that contain them; other files in the watch folder are ignored. Press Upload & Install to open the Upload & Install screen ready to send an item, or Workshop to convert it. Nothing is installed, unpacked or deleted by itself.",
            )}
          </p>

          {isPhone && (
            <Callout tone="info" title={tr("prowlarr_phone_title", undefined, "On a phone or tablet")}>
              <p>
                {tr(
                  "prowlarr_phone_body",
                  undefined,
                  "The watch folder must be a folder this device can read (for example one synced to it). If Prowlarr and your download client run on a NAS or PC, that watch folder is not visible here, so imports cannot appear automatically; searching, grabbing and the waiting list still work.",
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
            <ul
              className={
                "divide-y divide-[var(--color-border)]" +
                (imports.length > 10
                  ? " max-h-[52rem] overflow-y-auto pe-4 [scrollbar-gutter:stable]"
                  : "")
              }
            >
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
                const busy = removing === item.id;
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
                      {item.error && <p className="text-xs text-[var(--color-danger)]">{item.error}</p>}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1">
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
                "Fill this in once: Prowlarr URL, API key and the watch folders, then press Save and Test connection. Prowlarr chooses the download client and its category: each indexer sends grabs to the Download Client set on it in Prowlarr (or Prowlarr's default when none is set). For a client that only PS5Upload uses, add a second client with its own category in Prowlarr and pick it on the indexers you use here; Test connection shows every client, indexer and category.",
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
                <div className="space-y-2 sm:col-span-2">
                  <p className="text-xs font-medium text-[var(--color-muted)]">
                    {tr("prowlarr_watch_folder", undefined, "Watch folders")}
                  </p>
                  {watchFolders.length > 0 ? (
                    <ul className="flex flex-col gap-1.5">
                      {watchFolders.map((folder) => (
                        <li
                          key={folder}
                          className="flex items-center gap-2 rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-surface)] px-3 py-2"
                        >
                          {folder.startsWith("remote://") && (
                            <Server size={13} className="shrink-0 text-[var(--color-muted)]" />
                          )}
                          <span
                            className="min-w-0 flex-1 break-all font-mono text-xs"
                            title={folder}
                          >
                            {shownFolder(folder)}
                          </span>
                          <button
                            type="button"
                            onClick={() => removeWatchFolder(folder)}
                            className="shrink-0 rounded p-1 text-[var(--color-muted)] hover:text-[var(--color-bad)]"
                            title={tr(
                              "prowlarr_watch_remove",
                              undefined,
                              "Remove this watch folder",
                            )}
                            aria-label={tr(
                              "prowlarr_watch_remove",
                              undefined,
                              "Remove this watch folder",
                            )}
                          >
                            <X size={14} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-[var(--color-muted)]">
                      {tr(
                        "prowlarr_watch_empty",
                        undefined,
                        "No watch folder chosen yet. Pick the folder your download client saves grabs into.",
                      )}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      leftIcon={<FolderPlus size={14} />}
                      onClick={() => void pickLocalWatchFolder()}
                    >
                      {tr("prowlarr_watch_add_folder", undefined, "Add folder")}
                    </Button>
                    {servers.map((connection) => (
                      <Button
                        key={connection.id}
                        type="button"
                        size="sm"
                        variant="secondary"
                        leftIcon={<Server size={14} />}
                        onClick={() => void pickServerWatchFolder(connection)}
                      >
                        {tr(
                          "prowlarr_watch_add_server_folder",
                          { name: connection.name },
                          "Add a folder on {name}",
                        )}
                      </Button>
                    ))}
                    {meshFolders
                      .filter((folder) => folder.path)
                      .map((folder) => (
                        <Button
                          key={`${folder.drive}:${folder.member}:${folder.path}`}
                          type="button"
                          size="sm"
                          variant="secondary"
                          leftIcon={<HardDrive size={14} />}
                          title={folder.path}
                          onClick={() => addWatchFolder(folder.path)}
                        >
                          {tr(
                            "prowlarr_watch_add_mesh_folder",
                            { name: folder.name || tr("drive_title", undefined, "Mesh Drive") },
                            "Mesh Drive: {name}",
                          )}
                        </Button>
                      ))}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      leftIcon={<Plus size={14} />}
                      onClick={() => navigate("/shared-folders?add=1")}
                    >
                      {tr("browse_add_connection", undefined, "Add a connection…")}
                    </Button>
                  </div>
                  {watchSaving && (
                    <p className="text-xs text-[var(--color-muted)]">
                      {tr("prowlarr_watch_saving", undefined, "Saving the watch folders…")}
                    </p>
                  )}
                  {watchError && (
                    <p className="text-xs text-[var(--color-bad)]">
                      {tr(
                        "prowlarr_watch_save_failed",
                        { error: watchError },
                        "The watch folder was not saved: {error}",
                      )}
                    </p>
                  )}
                  <p className="text-xs text-[var(--color-muted)]">
                    {detectedCategory
                      ? tr(
                          "prowlarr_watch_folder_hint_cat",
                          { category: detectedCategory },
                          "Prowlarr saves grabs into category “{category}”. Pick that category's save folder: on this computer, in Docker the path inside the engine container, or a folder on a saved server. Add a folder for another category or a Usenet client's folder. Folders are saved as soon as you add or remove one.",
                        )
                      : tr(
                          "prowlarr_watch_folder_hint",
                          undefined,
                          "Pick where the download client saves grabs: on this computer or on a saved server (SMB, FTP, SFTP/WebDAV) without mounting it. Folders are saved as soon as you add or remove one; Test the connection to see which category Prowlarr uses.",
                        )}
                    {meshFolders.length > 0 && (
                      <>
                        {" "}
                        {tr(
                          "prowlarr_watch_mesh_hint",
                          undefined,
                          "A Mesh Drive folder you add here also syncs everything the download client saves there to its console home and other devices, so it is normally better to watch a folder outside Mesh Drive.",
                        )}
                      </>
                    )}
                  </p>
                </div>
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
                  {indexerClientsSummary && (
                    <p className="mt-1 text-xs">
                      {tr(
                        "prowlarr_indexer_clients",
                        { list: indexerClientsSummary },
                        "Indexer → download client: {list}",
                      )}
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
                  "In Prowlarr open Settings › Download Clients and look at the client(s) Prowlarr offers (for example qBittorrent). Note each one's Category; Prowlarr's default is “prowlarr”. Prowlarr picks the client set as Download Client on each indexer (Prowlarr › Indexers), or its default when an indexer has none. Want a client only for PS5Upload? Add a second one with its own category (e.g. ps5upload) and choose it on the indexers you use here.",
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
                  "Below, enter the Prowlarr URL and API key (Prowlarr › Settings › General), then pick that category's save folder under Watch folders with Add folder (or Add a folder on a saved server for a NAS/FTP/SFTP connection). Watch folders are saved the moment you add or remove one. Enter the URL and API key and press Save, then Test connection: it shows each download client with its category and which client each indexer uses. In the Windows/macOS/Linux app the folder dialog opens on this computer; in the Docker web UI the picker browses the engine's filesystem, so pick the path inside the engine container (e.g. /storage/downloads/torrents/prowlarr).",
                )}
              </li>
              <li>
                {tr(
                  "prowlarr_guide_step4",
                  undefined,
                  "Search for a game and press Grab on a release. Prowlarr sends it to the download client set on its indexer (or its default); it shows under Waiting for download until the download finishes. Clear empties the search and its results.",
                )}
              </li>
              <li>
                {tr(
                  "prowlarr_guide_step5",
                  undefined,
                  "Finished downloads show under Imports, filtered to PS5/PS4 content: packages, game folders/images and game archives (archives holding a package or game folder); loose non-game files and folders are ignored. Every item gets two buttons: Upload & Install opens the Upload & Install screen with it ready to send to the PS5 (its own unpacking, destinations and options do the rest); Workshop opens it in Workshop to convert it. Nothing is installed or unpacked by itself, and nothing is deleted unless you press Delete files.",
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
                    "Download progress is not shown here: the engine never signs in to your download client. The Waiting for download list shows what was grabbed; open qBittorrent, SABnzbd or your client for the percentage. Unpacking and install progress is shown on the Upload & Install screen after you press its button.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_client",
                    undefined,
                    "Prowlarr decides the download client and its category (per indexer in Prowlarr, or its default). PS5Upload has no separate client picker because Prowlarr ignores a client sent with a grab. Test connection shows each client, which client each indexer uses, and the categories the watch folders need.",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_remote",
                    undefined,
                    "Watch folders are read by the engine: local folders on its computer, or folders on a server saved under Shared Folders (SMB, FTP, SFTP/WebDAV). A NAS folder that is neither saved as a connection nor mounted locally is not visible.",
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
                    "Imports never install, unpack or upload by themselves: packages, archives, files and folders all go through Upload & Install (where you pick the destination and options and archives are handled its way) or Workshop. Nothing is deleted unless you press Delete files (which stops a torrent's seeding).",
                  )}
                </li>
                <li>
                  {tr(
                    "prowlarr_limit_phone",
                    undefined,
                    "Android/iOS: searching, grabbing and the waiting list work; the watch folder must be a folder the phone can read. For a NAS setup use the Docker web UI in the phone's browser.",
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
