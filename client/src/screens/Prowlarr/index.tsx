import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Download,
  ExternalLink,
  FolderOpen,
  Inbox,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
} from "lucide-react";

import {
  prowlarrApi,
  type ProwlarrImportItem,
  type ProwlarrImportStatus,
  type ProwlarrNonPkgAction,
  type ProwlarrRelease,
  type ProwlarrSettings,
  type ProwlarrTestResult,
  type ProwlarrView,
} from "../../api/prowlarr";
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Input,
  PageHeader,
  Select,
  Toggle,
} from "../../components";
import type { SelectOption } from "../../components/Select";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";
import { useTr } from "../../state/lang";
import { consoleName, useRosterStore } from "../../state/roster";
import {
  CATEGORY_PRESETS,
  categoryName,
  formatAge,
  importKindLabel,
  importStatusTone,
  loadSearchPrefs,
  parseMinSeeders,
  releaseKey,
  saveSearchPrefs,
  sortReleases,
  type ReleaseSort,
} from "./prowlarrView";

/** How often the imports list is refreshed while the screen is open. */
const IMPORTS_POLL_MS = 10_000;
/** How many releases one search shows. The engine caps at 300. */
const SEARCH_LIMIT = 100;
/** Where the chosen categories, indexers and sort order are remembered (this browser). */
const SEARCH_PREFS_KEY = "ps5upload.prowlarr.search";

const EMPTY_IMPORTS: ProwlarrImportItem[] = [];

/** Prowlarr: search the indexers, grab a release into the download client, and watch the
 *  finished downloads come in for the PS5 (engine prowlarr/). */
export default function ProwlarrScreen() {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);

  const [view, setView] = useState<ProwlarrView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const autoTested = useRef(false);

  // Settings form (the API key is write-only: the engine only says whether one is saved).
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [watchFolder, setWatchFolder] = useState("");
  const [autoInstall, setAutoInstall] = useState(false);
  const [defaultConsole, setDefaultConsole] = useState("");
  const [nonPkgAction, setNonPkgAction] = useState<ProwlarrNonPkgAction>("ignore");
  const [uploadDest, setUploadDest] = useState("/data/ps5upload");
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
  const [selectedIndexers, setSelectedIndexers] = useState<number[]>(initialPrefs.indexers);
  const [sort, setSort] = useState<ReleaseSort>(initialPrefs.sort);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<{ releases: ProwlarrRelease[]; total: number } | null>(null);
  const [grabbing, setGrabbing] = useState<string | null>(null);
  const [grabNotice, setGrabNotice] = useState<string | null>(null);

  // Imports.
  const [imports, setImports] = useState<ProwlarrImportItem[]>(EMPTY_IMPORTS);
  const [scanning, setScanning] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importConsole, setImportConsole] = useState("");
  const [importDest, setImportDest] = useState("/data/ps5upload");

  const applySettings = useCallback((settings: ProwlarrSettings) => {
    setUrl(settings.url);
    setWatchFolder(settings.watch_folder);
    setAutoInstall(settings.auto_install);
    setDefaultConsole(settings.default_console);
    setNonPkgAction(settings.non_pkg_action);
    setUploadDest(settings.upload_dest);
    setImportDest(settings.upload_dest || "/data/ps5upload");
    setMinSeeders(String(settings.min_seeders));
    setApiKey("");
  }, []);

  const runTest = useCallback(
    async (unsaved?: { url?: string; api_key?: string }) => {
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
    },
    [],
  );

  const refreshImports = useCallback(async (showError = false) => {
    try {
      const data = await prowlarrApi.imports();
      setImports(data.items);
      if (showError) setImportError(null);
    } catch (e) {
      if (showError) setImportError(humanizeCaught(e));
    }
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const loaded = await prowlarrApi.settings();
      setView(loaded);
      applySettings(loaded.settings);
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

  useEffect(() => {
    safeSetItem(
      SEARCH_PREFS_KEY,
      saveSearchPrefs({ categories: selectedCategories, indexers: selectedIndexers, sort }),
    );
  }, [selectedCategories, selectedIndexers, sort]);

  const configured = view?.status.configured ?? false;
  const hasSavedKey = view?.settings.has_api_key ?? false;

  const consoleOptions: SelectOption[] = useMemo(() => {
    const known = profiles.map((p) => ({ value: p.host, label: consoleName(p.name, p.host) }));
    const withCurrent = (current: string, noneLabel: string): SelectOption[] => {
      const list: SelectOption[] = [{ value: "", label: noneLabel }, ...known];
      if (current.trim() && !known.some((o) => o.value === current.trim())) {
        list.push({ value: current.trim(), label: current.trim() });
      }
      return list;
    };
    return withCurrent(defaultConsole, tr("prowlarr_console_none", undefined, "None — ask when running"));
  }, [defaultConsole, profiles, tr]);

  const importConsoleOptions: SelectOption[] = useMemo(() => {
    const list: SelectOption[] = [
      { value: "", label: tr("prowlarr_console_use_default", undefined, "Use the default console") },
      ...profiles.map((p) => ({ value: p.host, label: consoleName(p.name, p.host) })),
    ];
    if (importConsole.trim() && !list.some((o) => o.value === importConsole.trim())) {
      list.push({ value: importConsole.trim(), label: importConsole.trim() });
    }
    return list;
  }, [importConsole, profiles, tr]);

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
        tr("prowlarr_min_seeders_invalid", undefined, "Minimum seeders must be a whole number from 0 to 1000."),
      );
      return;
    }
    setSaving(true);
    try {
      const updated = await prowlarrApi.setSettings({
        url,
        watch_folder: watchFolder,
        auto_install: autoInstall,
        default_console: defaultConsole,
        non_pkg_action: nonPkgAction,
        upload_dest: uploadDest,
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
  }, [
    apiKey,
    applySettings,
    autoInstall,
    defaultConsole,
    minSeeders,
    nonPkgAction,
    runTest,
    uploadDest,
    url,
    watchFolder,
    tr,
  ]);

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

  const toggleCategory = useCallback((id: number) => {
    setSelectedCategories((current) =>
      current.includes(id) ? current.filter((c) => c !== id) : [...current, id],
    );
  }, []);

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
          categories: selectedCategories,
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
    [query, selectedCategories, selectedIndexers],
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
            "Sent “{title}” to Prowlarr's download client. It will show under Imports when it finishes downloading.",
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
    } catch (e) {
      setImportError(humanizeCaught(e));
    } finally {
      setScanning(false);
    }
  }, []);

  const runImport = useCallback(
    async (item: ProwlarrImportItem) => {
      setRunning(item.id);
      setImportError(null);
      try {
        const target = importConsole.trim() || defaultConsole.trim();
        const dest = importDest.trim();
        await prowlarrApi.runImport(item.id, {
          ...(target ? { console: target } : {}),
          ...(item.kind !== "pkg" && dest ? { dest } : {}),
        });
        await refreshImports(true);
      } catch (e) {
        setImportError(humanizeCaught(e));
      } finally {
        setRunning(null);
      }
    },
    [defaultConsole, importConsole, importDest, refreshImports],
  );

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
        return tr("prowlarr_status_ignored", undefined, "Ignored");
      case "extracting":
        return tr("prowlarr_status_extracting", undefined, "Unpacking…");
      case "extracted":
        return tr("prowlarr_status_extracted", undefined, "Unpacked");
    }
  };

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

  const status = view?.status;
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
          clients: testResult.download_clients.filter((c) => c.enable).length,
        },
        "Connected to Prowlarr {version}: {indexers} enabled indexer(s), {clients} download client(s).",
      )
    : null;

  return (
    <div className="app-page flex flex-col gap-3">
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
              label={tr("prowlarr_query", undefined, "Search")}
              placeholder={tr("prowlarr_query_placeholder", undefined, "Game title, release name…")}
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
              {tr("prowlarr_categories", undefined, "Categories")}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {CATEGORY_PRESETS.map((preset) => {
                const active = selectedCategories.includes(preset.id);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleCategory(preset.id)}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
                        : "border-[var(--color-border-strong)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    {tr(preset.key, undefined, preset.label)}
                  </button>
                );
              })}
            </div>
            {selectedCategories.length === 0 && (
              <p className="text-xs text-[var(--color-muted)]">
                {tr("prowlarr_categories_all", undefined, "No category chosen: every category is searched.")}
              </p>
            )}
          </div>

          {enabledIndexers.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-[var(--color-muted)]">
                {tr("prowlarr_indexers", undefined, "Indexers")}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {enabledIndexers.map((indexer) => {
                  const active = selectedIndexers.includes(indexer.id);
                  return (
                    <button
                      key={indexer.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleIndexer(indexer.id)}
                      className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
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
                      "Type a name above and pick a result to send to Prowlarr's download client.",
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
                "Try a shorter name, other categories, or lower the minimum seeders in the settings.",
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
                      { value: "seeders", label: tr("prowlarr_sort_seeders", undefined, "Seeders") },
                      { value: "size", label: tr("prowlarr_sort_size", undefined, "Largest first") },
                      { value: "date", label: tr("prowlarr_sort_date", undefined, "Newest first") },
                      { value: "title", label: tr("prowlarr_sort_title", undefined, "Title A–Z") },
                      { value: "indexer", label: tr("prowlarr_sort_indexer", undefined, "Indexer") },
                    ]}
                  />
                </div>
              </div>
              <ul className="divide-y divide-[var(--color-border)]">
                {shownReleases.map((release) => {
                  const key = releaseKey(release);
                  const busy = grabbing === key;
                  const cats = categoryName(release.categories);
                  const age = formatAge(release.publish_date);
                  return (
                    <li key={key} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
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
              "Finished downloads in the watch folder appear here. Packages are installed through the engine queue; other content is uploaded only when the settings say so.",
            )}
          </p>

          {status?.watching && !status.folder_exists && (
            <Callout tone="info" title={tr("prowlarr_folder_missing", undefined, "The watch folder does not exist yet")}>
              <p>
                {tr(
                  "prowlarr_folder_missing_body",
                  { path: view?.settings.watch_folder ?? "" },
                  "It will be created at the first grab into the category. Checked folder: {path}",
                )}
              </p>
            </Callout>
          )}

          {importError && (
            <Callout tone="error" title={tr("prowlarr_import_failed", undefined, "The import action did not work")}>
              <p>{importError}</p>
            </Callout>
          )}

          {imports.length > 0 && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Select
                label={tr("prowlarr_import_console", undefined, "Console for “Install” / “Send” below")}
                value={importConsole}
                onChange={(e) => setImportConsole(e.target.value)}
                options={importConsoleOptions}
              />
              {imports.some((i) => (i.kind === "other" || i.kind === "folder") && i.status === "ready") && (
                <Input
                  label={tr("prowlarr_import_dest", undefined, "Destination on the PS5 for “Send”")}
                  placeholder="/data/ps5upload"
                  value={importDest}
                  onChange={(e) => setImportDest(e.target.value)}
                  hint={tr(
                    "prowlarr_import_dest_hint",
                    undefined,
                    "A file or folder is uploaded to <destination>/<name>, like Upload & Install.",
                  )}
                />
              )}
            </div>
          )}

          {imports.length === 0 ? (
            <EmptyState
              icon={Inbox}
              title={tr("prowlarr_no_imports", undefined, "No imports yet")}
              message={tr(
                "prowlarr_no_imports_body",
                undefined,
                "When a download finishes in the watch folder, it shows up here.",
              )}
            />
          ) : (
            <ul className="divide-y divide-[var(--color-border)]">
              {imports.map((item) => (
                <li key={item.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="font-medium break-words">{item.name}</p>
                      <Badge tone="neutral" size="sm">
                        {importKindLabel(item.kind)}
                      </Badge>
                      <Badge tone={importStatusTone(item.status)} size="sm">
                        {statusLabel(item.status)}
                      </Badge>
                    </div>
                    {item.package && (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        {item.package.platform && (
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
                        {item.package.kind && (
                          <Badge tone="neutral" size="sm">
                            {pkgKindLabel(item.package.kind)}
                          </Badge>
                        )}
                        {(item.package.title || item.package.title_id) && (
                          <span className="font-medium text-[var(--color-text)]">
                            {item.package.title || item.package.title_id}
                          </span>
                        )}
                        {item.package.title_id && item.package.title && (
                          <span className="font-mono text-[var(--color-muted)]">
                            {item.package.title_id}
                          </span>
                        )}
                        {item.package.app_ver && (
                          <span className="text-[var(--color-muted)]">
                            {tr("prowlarr_pkg_version", { version: item.package.app_ver }, "v{version}")}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--color-muted)]">
                      {item.group && item.group !== item.name && <span>{item.group}</span>}
                      <span>{formatBytes(item.size)}</span>
                      {item.console && <span>{tr("prowlarr_on_console", { console: item.console }, "→ {console}")}</span>}
                      {item.queue_item && <span>{item.queue_item}</span>}
                    </div>
                    <p className="break-all font-mono text-[11px] text-[var(--color-muted)]">{item.path}</p>
                    {item.error && <p className="text-xs text-[var(--color-danger)]">{item.error}</p>}
                    {item.kind === "archive" && item.status === "ready" && (
                      <p className="text-xs text-[var(--color-muted)]">
                        {tr(
                          "prowlarr_archive_note",
                          undefined,
                          "Archives are not installed automatically: unpack it, or send it with Upload & Install.",
                        )}
                      </p>
                    )}
                  </div>
                  {item.status === "ready" && item.kind !== "archive" && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="primary"
                        size="sm"
                        loading={running === item.id}
                        disabled={running !== null}
                        leftIcon={item.kind === "pkg" ? <Play size={14} /> : <FolderOpen size={14} />}
                        onClick={() => void runImport(item)}
                      >
                        {item.kind === "pkg"
                          ? tr("prowlarr_install_now", undefined, "Install on PS5")
                          : tr("prowlarr_send_now", undefined, "Send to PS5")}
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      {/* Settings */}
      <Card
        title={tr("prowlarr_settings_title", undefined, "Connection & settings")}
        icon={SlidersHorizontal}
      >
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
              hint={tr("prowlarr_url_hint", undefined, "The address you open Prowlarr at, with http:// or https://.")}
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
            <Input
              label={tr("prowlarr_watch_folder", undefined, "Watch folder on this computer")}
              placeholder={tr("prowlarr_watch_folder_placeholder", undefined, "The download client's save folder for its category")}
              value={watchFolder}
              onChange={(e) => setWatchFolder(e.target.value)}
              hint={
                detectedCategory
                  ? tr(
                      "prowlarr_watch_folder_hint_cat",
                      { category: detectedCategory },
                      "Prowlarr saves grabs into category “{category}”. Set this to that category's save folder on this computer.",
                    )
                  : tr(
                      "prowlarr_watch_folder_hint",
                      undefined,
                      "Where the download client saves grabs (qBittorrent: the category's save path). Test the connection to see which category Prowlarr uses.",
                    )
              }
            />
            <Select
              label={tr("prowlarr_default_console", undefined, "Default console")}
              value={defaultConsole}
              onChange={(e) => setDefaultConsole(e.target.value)}
              options={consoleOptions}
              hint={tr("prowlarr_default_console_hint", undefined, "Installs and uploads go here unless another console is chosen.")}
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

          <Toggle
            checked={autoInstall}
            onChange={setAutoInstall}
            label={tr("prowlarr_auto_install", undefined, "Install finished packages by themselves")}
            hint={tr(
              "prowlarr_auto_install_hint",
              undefined,
              "A finished .pkg is queued for the default console. Off: it waits as “ready” under Imports until you run it.",
            )}
          />

          <div className="grid gap-4 sm:grid-cols-2">
            <Select
              label={tr("prowlarr_non_pkg", undefined, "Other content (not a .pkg)")}
              value={nonPkgAction}
              onChange={(e) => setNonPkgAction(e.target.value as ProwlarrNonPkgAction)}
              options={[
                { value: "ignore", label: tr("prowlarr_non_pkg_ignore", undefined, "Leave it in the folder (listed as ignored)") },
                { value: "send", label: tr("prowlarr_non_pkg_send", undefined, "Upload it to the console") },
              ]}
            />
            {nonPkgAction === "send" && (
              <Input
                label={tr("prowlarr_upload_dest", undefined, "Upload destination on the PS5")}
                placeholder="/data/ps5upload"
                value={uploadDest}
                onChange={(e) => setUploadDest(e.target.value)}
                hint={tr("prowlarr_upload_dest_hint", undefined, "A folder on the console, such as /data/ps5upload, /mnt/ext0 or /mnt/usb0.")}
              />
            )}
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
            <Button
              type="submit"
              variant="primary"
              loading={saving}
              leftIcon={<Download size={14} />}
            >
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
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => void removeKey()}
              >
                {tr("prowlarr_remove_key", undefined, "Remove saved API key")}
              </Button>
            )}
          </div>
        </form>
      </Card>
    </div>
  );
}
