import { Link, useSearchParams } from "react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Send,
  ExternalLink,
  CheckCircle2,
  HardDrive,
  AlertTriangle,
  Trash2,
  X,
  PackagePlus,
  ListPlus,
  ChevronRight,
  Download,
  RefreshCw,
} from "lucide-react";
import { openExternalUrl as openExternal } from "../../lib/openExternalUrl";
import { PPR_PATCH_REPO } from "../../lib/fpkgPrereqs";
import { useConnectionStore } from "../../state/connection";
import { pushNotification } from "../../state/notifications";
import { withConsolePrefix } from "../../state/roster";
import {
  payloadsCatalog,
  payloadsLocalInventory,
  payloadsSources,
  payloadsRemoveSource,
  cheatsStatus,
  processList,
  sendPayloadChecked,
  type PayloadSourceInfo,
  type PayloadInfo,
  type PayloadLocalEntry,
} from "../../api/ps5";
import { payloadSendRefusalText } from "../../lib/payloadSendRefusal";
import { Button, ErrorCard, Badge, Input, OverflowMenu, Spinner } from "../../components";
import type { OverflowMenuItem } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { CHEATS_CLASH, CLASHES, runningClashes } from "./hub/clash";
import {
  autoloadKey,
  autoloadKeys,
  listedEntry,
  pmDelete,
  pmOverview,
  pmSetAutoload,
  pmStore,
  type PmOverview,
  type PmStoredPayload,
} from "../../api/payloadManager";
import { downloadPayload, downloadsHere, payloadVersions, removeDownload, type PayloadVersion } from "../../api/payloadDownloads";
import { PayloadSourceError } from "../../api/payloadSources";
import { checkPayloadUpdates, payloadUpdatesOverview, rollbackPayload, type PayloadUpdateRow, type PayloadUpdateState } from "../../api/payloadUpdates";
import { markPayloadUpdatesSeen } from "../../lib/payloadUpdateNotices";
import { formatBytes } from "../../lib/format";
import { sourceProblemText } from "./PayloadSources";
import { catalogueMatch, forgetPmStore, pmRecords, recordPmStore, tagIsNewer } from "../../lib/pmUpdates";
import { consoleAddr, hostOf } from "../../lib/addr";
import { payloadErrorText } from "../../lib/payloadErrors";
import { isTauriEnv } from "../../lib/tauriEnv";
import { useTr } from "../../state/lang";
import { catalogText } from "../../lib/payloadCatalogText";
import UsbAutoloaderModal from "./UsbAutoloaderModal";
import PayloadSourcesSection from "./PayloadSources";
import { payloadCardLink } from "./payloadTabs";
import { groupCatalog, type CatalogGroupId } from "./catalogGroups";

/**
 * Payloads › Library: every payload once, grouped by what it is for (catalogGroups.ts), one line
 * each: Download it (its project's newest release, or any other one, pre-releases included), Send
 * it, Update it, and keep it in the console's Payload Manager. Projects the user adds as sources (PayloadSources.tsx) have their own section at
 * the end. Nothing is downloaded or sent unless asked.
 */
export default function CatalogPanel() {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const [catalog, setCatalog] = useState<PayloadInfo[] | null>(null);
  const [inventory, setInventory] = useState<PayloadLocalEntry[]>([]);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [usbWizardOpen, setUsbWizardOpen] = useState(false);
  // `?q=` pre-fills the filter, so a link elsewhere can open the library on one family (e.g. kstuff).
  const [searchParams] = useSearchParams();
  const [query, setQuery] = useState(() => searchParams.get("q") ?? "");
  // What the console's Payload Manager (:8084) keeps; null: it does not answer, and its actions
  // are not offered.
  const [pm, setPm] = useState<Extract<PmOverview, { present: true }> | null>(null);
  const { confirm: confirmStore, dialog: storeDialog } = useConfirm();
  const pmGen = useRef(0);
  const refreshPm = useCallback(async () => {
    const h = host.trim();
    const gen = ++pmGen.current;
    if (!h) return setPm(null);
    const v = await pmOverview(h).catch(() => null);
    if (gen === pmGen.current) setPm(v?.present ? v : null);
  }, [host]);
  useEffect(() => {
    setPm(null);
    void refreshPm();
  }, [refreshPm]);

  // Newer releases of what is on this computer: the last check's, then a fresh one (the engine
  // keeps each project's answer an hour, so opening the page asks little).
  const [updates, setUpdates] = useState<Record<string, PayloadUpdateRow>>({});
  const [checking, setChecking] = useState(false);
  const showUpdates = useCallback((st: PayloadUpdateState) => {
    setUpdates(Object.fromEntries((st.rows ?? []).map((r) => [r.payload_id, r])));
    // What is on screen is not announced again as a notice.
    markPayloadUpdatesSeen(st);
  }, []);
  const checkUpdates = useCallback(
    async (force: boolean) => {
      setChecking(true);
      try {
        showUpdates(await checkPayloadUpdates(force));
      } catch (e) {
        if (force) {
          pushNotification("error", tr("pu_check_failed", undefined, "Couldn't check for payload updates"), {
            body: e instanceof Error ? e.message : String(e),
          });
        }
      } finally {
        setChecking(false);
      }
    },
    [showUpdates, tr],
  );
  useEffect(() => {
    payloadUpdatesOverview()
      .then((v) => showUpdates(v.state))
      .catch(() => undefined);
    void checkUpdates(false);
    // Once per visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Client-side filter over the already-loaded catalog (name / role /
  // description / repo). Cheap — the catalog is ~two dozen entries. The user's own sources
  // (custom repos) are cards of the sources section instead.
  const visibleCatalog = (catalog ?? []).filter((p) => {
    if (p.is_custom) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const text = catalogText(tr, p);
    return [p.display_name, text.role, text.description, p.role, p.description, p.repo_owner, p.repo_name]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  useEffect(() => {
    payloadsCatalog()
      .then((v) => setCatalog(Array.isArray(v) ? v : []))
      .catch((e) => {
        setErrors((prev) => ({ ...prev, _global: String(e) }));
      });
    refreshInventory();
    // Mount-once: `refreshInventory` is identity-stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshInventory = useCallback(async () => {
    try {
      const inv = await payloadsLocalInventory();
      // An engine that answers without a list (an older one, or an odd answer) is an empty one.
      setInventory(Array.isArray(inv) ? inv : []);
    } catch (e) {
      setErrors((prev) => ({ ...prev, _inventory: String(e) }));
    }
  }, []);

  const reloadCatalog = useCallback(async () => {
    try {
      const v = await payloadsCatalog();
      setCatalog(Array.isArray(v) ? v : []);
    } catch (e) {
      setErrors((prev) => ({ ...prev, _global: String(e) }));
    }
  }, []);

  // ── Payload lists added before (#829): shown so they can be removed; none can be added. ──
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sources, setSources] = useState<PayloadSourceInfo[]>([]);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    payloadsSources()
      .then((list) => {
        if (!cancelled) setSources(Array.isArray(list) ? list : []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleRemoveSource(s: PayloadSourceInfo) {
    if (sourceBusy) return;
    setSourceBusy(true);
    setSourceError(null);
    try {
      await payloadsRemoveSource(s.id);
      setSources(await payloadsSources());
      await reloadCatalog();
      await refreshInventory();
      pushNotification("info", tr("payloads_custom_removed", { name: s.name }, `Removed ${s.name}`));
    } catch (e) {
      setSourceError(payloadErrorText(tr, e));
    } finally {
      setSourceBusy(false);
    }
  }

  const inventoryById = useMemo(() => {
    const m: Record<string, PayloadLocalEntry> = {};
    for (const i of inventory) m[i.payload_id] = i;
    return m;
  }, [inventory]);

  const setBusy = (id: string, busy: boolean) => {
    // A new try starts clean: the last failure used to stay on the card after a later success.
    if (busy) {
      setErrors((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  /** Keep a cached payload on the console, in Payload Manager's own storage, under the
   *  file's name (so it lands in the same folder Payload Manager's repository install would
   *  use). An existing folder is confirmed first: storing removes that folder's other files. */
  async function handleStore(id: string, local: { path: string; version: string } | undefined = inventoryById[id], known = false) {
    const h = host.trim();
    if (!local || !h) return;
    const filename = local.path.split(/[\\/]/).pop() || `${id}.elf`;
    setBusy(id, true);
    try {
      let r = await pmStore(h, filename, local.path, known);
      if (!r.stored) {
        const ok = await confirmStore({
          title: tr(
            "payloads_pm_store_confirm_title",
            { folder: r.folder },
            `Replace Payload Manager's "${r.folder}" folder?`,
          ),
          message: r.fileExists
            ? tr(
                "payloads_pm_store_confirm_same",
                { name: filename },
                `Payload Manager already has ${filename}. Storing replaces it, and removes any other file in that folder.`,
              )
            : tr(
                "payloads_pm_store_confirm_other",
                { folder: r.folder },
                `Payload Manager already has a "${r.folder}" folder. Storing into it removes the other files there (an older version, usually).`,
              ),
          confirmLabel: tr("payloads_pm_store", undefined, "Store in Payload Manager"),
          destructive: true,
        });
        if (!ok) return;
        r = await pmStore(h, filename, local.path, true);
        if (!r.stored) return;
      }
      // So the Payload Manager tab can offer this one's updates later.
      recordPmStore(hostOf(h), filename, id, local.version);
      await refreshPm();
      pushNotification(
        "success",
        withConsolePrefix(h, tr("payloads_pm_stored_title", { name: filename }, `Stored ${filename} in Payload Manager`)),
        { link: payloadCardLink("payload-manager") },
      );
    } catch (e) {
      setErrors((prev) => ({ ...prev, [id]: String(e) }));
      pushNotification(
        "error",
        withConsolePrefix(h, tr("payloads_pm_store_failed", { id }, `Couldn't store ${id} in Payload Manager`)),
        { body: String(e), link: "/payloads" },
      );
    } finally {
      setBusy(id, false);
    }
  }

  /** Payload `id`'s copy in Payload Manager: the one this app stored, else one by its file name. */
  const inPm = (id: string): { p: PmStoredPayload; version: string; ours: boolean } | null => {
    if (!pm || !catalog) return null;
    const rec = pmRecords(hostOf(host));
    const ours = pm.payloads.find((p) => rec[p.filename]?.id === id);
    if (ours) return { p: ours, version: rec[ours.filename].tag, ours: true };
    const named = pm.payloads.find((p) => !rec[p.filename] && catalogueMatch(p, inventory, catalog) === id);
    return named ? { p: named, version: named.version, ours: false } : null;
  };

  const nameOf = (id: string) => catalog?.find((p) => p.id === id)?.display_name ?? id;
  const problemText = (e: unknown) =>
    e instanceof PayloadSourceError
      ? sourceProblemText(tr, e.problem)
      : e instanceof Error
        ? e.message
        : String(e);

  const [bootBusy, setBootBusy] = useState(false);

  /** Runs one action of row `id`; a failure is said on the row. */
  async function act(id: string, work: () => Promise<void>) {
    setBusy(id, true);
    try {
      await work();
    } catch (e) {
      const why = problemText(e);
      setErrors((prev) => ({ ...prev, [id]: why }));
    } finally {
      setBusy(id, false);
    }
  }

  /** Downloads a release of `id` (the newest one without `tag`). A copy this app keeps in Payload
   *  Manager is brought along when it updates. */
  const handleDownload = (id: string, tag?: string, file?: string) =>
    act(id, async () => {
      const before = inventoryById[id];
      const stored = inPm(id);
      const d = await downloadPayload(id, tag, file);
      await refreshInventory();
      await payloadUpdatesOverview().then((v) => showUpdates(v.state)).catch(() => undefined);
      void checkUpdates(false);
      pushNotification(
        "success",
        before
          ? tr("payloads_updated", { name: nameOf(id), version: d.version }, `${nameOf(id)} is now ${d.version}`)
          : tr("payloads_downloaded", { name: nameOf(id), version: d.version }, `Downloaded ${nameOf(id)} ${d.version}`),
      );
      if (before && stored?.ours && stored.version !== d.version) await handleStore(id, d, true);
    });

  const updatable = Object.values(updates).filter((r) => downloadsHere() && r.update_available && inventoryById[r.payload_id]);
  async function handleUpdateAll() {
    for (const r of updatable) await handleDownload(r.payload_id);
  }

  const handleRollback = (id: string) =>
    act(id, async () => {
      const r = await rollbackPayload(id);
      await refreshInventory();
      await payloadUpdatesOverview().then((v) => showUpdates(v.state));
      pushNotification("success", tr("pu_rolled_back", { name: nameOf(id), version: r.to }, `Rolled ${nameOf(id)} back to ${r.to}`));
    });

  const handleRemoveDownload = (id: string) =>
    act(id, async () => {
      await removeDownload(id);
      await refreshInventory();
    });

  async function handleRemoveFromPm(id: string) {
    const stored = inPm(id);
    if (!stored) return;
    const ok = await confirmStore({
      title: tr("pm_delete_confirm_title", { name: stored.p.filename }, `Delete ${stored.p.filename} from Payload Manager?`),
      message: tr(
        "pm_delete_confirm_body_v2",
        undefined,
        "The stored file and its details are removed from the console. Files on this computer aren't touched.",
      ),
      confirmLabel: tr("delete", undefined, "Delete"),
      destructive: true,
    });
    if (!ok) return;
    await act(id, async () => {
      await pmDelete(host, stored.p.filename);
      forgetPmStore(hostOf(host), stored.p.filename);
      await refreshPm();
    });
  }

  const handleBoot = async (id: string) => {
    if (bootBusy) return;
    setBootBusy(true);
    await act(id, async () => {
      const stored = inPm(id);
      // The list as it is on the PS5 now: the whole list is written back.
      const now = await pmOverview(host);
      const boot = now?.present ? now.autoload : null;
      if (!stored || !boot) return;
      const listed = bootOf(pm!, stored.p) === true;
      const others = boot.list.filter((e) => !e.startsWith("!") && listedEntry([e], stored.p) === null).length;
      if (!listed && !boot.enabled && others > 0) {
        const ok = await confirmStore({
          title: tr("payloads_boot_on_title", undefined, "Turn on loading at boot?"),
          message: tr(
            "payloads_boot_on_body",
            { n: others },
            `Loading at boot is off on this PS5. Turning it on also loads what is already in its list (${others}).`,
          ),
          confirmLabel: tr("pm_autoload_add", undefined, "Load at boot"),
        });
        if (!ok) return;
      }
      const keys = autoloadKeys(stored.p);
      const list = listed ? boot.list.filter((e) => !keys.includes(e)) : [...boot.list.filter((e) => !keys.includes(e)), autoloadKey(stored.p)];
      // Adding one means it should load: the list is turned on with it.
      await pmSetAutoload(host, listed ? boot.enabled : true, list);
      await refreshPm();
    });
    setBootBusy(false);
  };

  /** Nothing to send to yet: said on the row (or at the top, for a file of no row). */
  const needsHost = (id: string): boolean => {
    if (host?.trim()) return false;
    setErrors((prev) => ({
      ...prev,
      [id]: tr("payloads_no_host", undefined, "No PS5 host set. Connect on the Connection screen first."),
    }));
    return true;
  };

  /** What to ask before payload `id` goes to the console: whether it clashes with what runs there.
   *  False: the user kept it back. */
  async function clashesAccepted(id: string): Promise<boolean> {
    // A payload that clashes with one already running (two homebrew enablers): ask first.
    if (CLASHES[id] && catalog) {
      const running = await processList(consoleAddr(host.trim()))
        .then((r) => r.processes)
        .catch(() => null); // no list: send as before
      const clash = running ? runningClashes(id, catalog, running) : [];
      if (clash.length > 0) {
        const name = nameOf(id);
        const ok = await confirmStore({
          title: tr(
            "payloads_clash_title",
            { other: clash.join(", ") },
            `${clash.join(", ")} is running on this PS5`,
          ),
          message: tr(
            "payloads_clash_body",
            { name, other: clash.join(", ") },
            `${name} and ${clash.join(", ")} should not run at the same time: ${name} may not start, or the PS5 may stop responding. Restart the PS5 and send only one of them. Send it anyway?`,
          ),
          confirmLabel: tr("payloads_clash_send", undefined, "Send anyway"),
        });
        if (!ok) return false;
      }
    }
    // A payload that patches the running game while PS5Upload's Cheats engine is on: ask first.
    if (CHEATS_CLASH.has(id)) {
      const cheatsOn = await cheatsStatus(consoleAddr(host.trim()))
        .then((s) => s.enabled)
        .catch(() => false); // no answer: send as before
      if (cheatsOn) {
        const name = nameOf(id);
        const ok = await confirmStore({
          title: tr("payloads_cheats_clash_title", undefined, "Cheats is on on this PS5"),
          message: tr(
            "payloads_cheats_clash_body",
            { name },
            `${name} and PS5Upload's Cheats both change the running game, and together the game may crash. Turn Cheats off before you start a game with ${name}. Send it anyway?`,
          ),
          confirmLabel: tr("payloads_clash_send", undefined, "Send anyway"),
        });
        if (!ok) return false;
      }
    }
    return true;
  }

  /** Runs one send for row `id` (busy, the notification, or why it failed on the row). */
  async function runSend(
    id: string,
    sentTitle: string,
    sentBody: (viaPayloadManager: boolean) => string,
    send: () => Promise<boolean>,
  ) {
    setBusy(id, true);
    try {
      const viaPayloadManager = await send();
      pushNotification("success", withConsolePrefix(host, sentTitle), { body: sentBody(viaPayloadManager) });
    } catch (e) {
      const why = payloadSendRefusalText(e);
      setErrors((prev) => ({ ...prev, [id]: why }));
      pushNotification("error", withConsolePrefix(host, tr("payloads_send_failed", { id }, `Send failed: ${id}`)), {
        body: why,
        link: "/payloads",
      });
    } finally {
      setBusy(id, false);
    }
  }

  async function handleSend(id: string) {
    const local = inventoryById[id];
    if (!local || needsHost(id)) return;
    if (!(await clashesAccepted(id))) return;
    const version = local.version || "?";
    await runSend(
      id,
      tr("payloads_sent_title", { id, host: host.trim() }, `Sent ${id} → ${host.trim()}`),
      // Say which way it went: when :9021 is dead the file is launched
      // through Payload Manager (:8084) instead.
      (viaPayloadManager) =>
        viaPayloadManager
          ? tr(
              "payloads_sent_body_pm",
              { version },
              `Port 9021 didn't answer, so payload v${version} was launched through Payload Manager (:8084) instead. Check the PS5 for its notification.`,
            )
          : tr(
              "payloads_sent_body",
              { version },
              `Payload v${version} sent to the loader on :9021. Check the PS5 for its notification.`,
            ),
      async () => (await sendPayloadChecked(host.trim(), local.path)).viaPayloadManager,
    );
  }

  if (!catalog) {
    // Loading vs failure: distinguish so the user isn't stuck on
    // "Loading catalogue…" forever when payloadsCatalog() rejected.
    if (errors._global) {
      return (
        <div className="w-full">
          <ErrorCard
            title={tr(
              "payloads_load_failed",
              undefined,
              "Could not load catalogue",
            )}
            detail={errors._global}
          />
        </div>
      );
    }
    return (
      <div className="text-sm text-[var(--color-muted)]">
        {tr("payloads_loading", undefined, "Loading catalogue…")}
      </div>
    );
  }

  return (
    <div className="w-full">
      <div className="space-y-3">
        <div>
          {/* Wraps on a phone: the search box takes its own full-width row
              instead of being squeezed to nothing beside the buttons. */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full sm:w-64">
              <Input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr(
                  "payloads_search_placeholder",
                  undefined,
                  "Search payloads…",
                )}
                aria-label={tr("payloads_search", undefined, "Search payloads")}
                className="text-xs"
              />
            </div>
            {sources.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<ListPlus size={12} />}
                onClick={() => {
                  setSourcesOpen((v) => !v);
                  setSourceError(null);
                }}
              >
                {tr("payloads_sources_button", undefined, "Payload sources")}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              leftIcon={checking ? <Spinner size={12} tone="inherit" /> : <RefreshCw size={12} />}
              disabled={checking}
              onClick={() => void checkUpdates(true)}
            >
              {tr("payloads_check_updates", undefined, "Check for updates")}
            </Button>
            {updatable.length > 1 && (
              <Button variant="primary" size="sm" leftIcon={<Download size={12} />} onClick={() => void handleUpdateAll()} disabled={busyIds.size > 0}>
                {tr("payloads_update_all", { count: updatable.length }, `Update all (${updatable.length})`)}
              </Button>
            )}
            {/* It writes to a stick plugged into this computer: not something a browser can do. */}
            {isTauriEnv() && (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<HardDrive size={12} />}
                onClick={() => setUsbWizardOpen(true)}
              >
                {tr(
                  "payloads_open_usb_wizard_v2",
                  undefined,
                  "Make a USB payload stick",
                )}
              </Button>
            )}
          </div>
        </div>
        {sourcesOpen && sources.length > 0 && (
          <div className="rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--color-text)]">
                {tr("payloads_sources_button", undefined, "Payload sources")}
              </span>
              <button
                type="button"
                onClick={() => setSourcesOpen(false)}
                className="text-[var(--color-muted)] hover:text-[var(--color-text)]"
                aria-label={tr("close", undefined, "Close")}
              >
                <X size={14} />
              </button>
            </div>
            <p className="mb-2 text-xs text-[var(--color-muted)]">
              {tr(
                "payloads_sources_hint_removed",
                undefined,
                "Payload lists you added before. ps5upload no longer reads them or downloads from them, and new ones can't be added. Copies already saved on this computer can still be sent.",
              )}
            </p>
            {sourceError && (
              <div className="mt-2 text-xs text-[var(--color-bad)]">{sourceError}</div>
            )}
            <ul className="mt-3 space-y-2">
              {sources.map((s) => (
                <li
                  key={s.id}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-2"
                >
                  <div className="min-w-0 flex-1 text-xs">
                    <div className="font-medium text-[var(--color-text)]">{s.name}</div>
                    <div className="break-all text-[var(--color-muted)]">{s.url}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRemoveSource(s)}
                    disabled={sourceBusy}
                    className="inline-flex items-center gap-1 text-xs text-[var(--color-muted)] hover:text-[var(--color-bad)] disabled:opacity-50"
                  >
                    <Trash2 size={11} />
                    {tr("payloads_custom_remove_short", undefined, "Remove")}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {errors._global && (
          <ErrorCard
            title={tr(
              "payloads_load_failed",
              undefined,
              "Could not load catalogue",
            )}
            detail={errors._global}
          />
        )}
        {errors._inventory && (
          // Without this banner an unreadable library would show every saved copy as missing.
          <ErrorCard
            title={tr(
              "payloads_inventory_failed",
              undefined,
              "Could not read local payload cache",
            )}
            detail={errors._inventory}
          />
        )}
        {query.trim() && visibleCatalog.length === 0 && (
          <div className="rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] p-6 text-center text-xs text-[var(--color-muted)]">
            {tr(
              "payloads_search_no_match",
              { query: query.trim() },
              `No payloads match "${query.trim()}".`,
            )}
          </div>
        )}
        {groupCatalog(visibleCatalog).map((g) => (
          <section key={g.id} data-testid={`catalog-group-${g.id}`}>
            <h2 className="mb-1.5 mt-5 text-sm font-semibold">{groupTitle(tr, g.id)}</h2>
            {g.id === "start" && (
              <p className="mb-2 text-xs text-[var(--color-muted)]">
                <Link to="/connection" className="underline">
                  {tr("connection_elfldr_first_title", undefined, "Load elfldr first.")}
                </Link>{" "}
                {tr("connection_elfldr_first_short", undefined, "With an autoloader or PLDMGR, put elfldr before ps5upload.elf, or the helper drops after a few seconds.")}
              </p>
            )}
            <ul className="surface-panel divide-y divide-[var(--color-border)] has-[[role=menu]]:relative has-[[role=menu]]:z-20">
              {g.items.map((p) => (
                <PayloadRow
                  key={p.id}
                  info={p}
                  local={inventoryById[p.id]}
                  update={updates[p.id]}
                  pm={pm ? { stored: inPm(p.id), boot: bootOf(pm, inPm(p.id)?.p) } : null}
                  busy={busyIds.has(p.id)}
                  bootBusy={bootBusy}
                  error={errors[p.id]}
                  onDownload={(tag, file) => void handleDownload(p.id, tag, file)}
                  onSend={() => void handleSend(p.id)}
                  onStore={() => {
                    const st = inPm(p.id);
                    void handleStore(p.id, undefined, !!st?.ours);
                  }}
                  onRemoveFromPm={() => void handleRemoveFromPm(p.id)}
                  onBoot={() => void handleBoot(p.id)}
                  onRollback={() => void handleRollback(p.id)}
                  onRemoveDownload={() => void handleRemoveDownload(p.id)}
                  onOpenHomepage={() => {
                    void openExternal(p.homepage);
                  }}
                />
              ))}
            </ul>
            {g.id === "kstuff" && (
              <p className="mt-2 text-xs text-[var(--color-muted)]">
                {tr(
                  "payloads_fpkg_ppr_note_v3",
                  undefined,
                  "Up to firmware 11.40, installing fake packages can also need a53_ppr_install_fast.elf, which is not in this list: no download is published for it, and it is built from the source on GitHub. Upload & Install lists everything fake packages need.",
                )}{" "}
                <button type="button" className="underline" onClick={() => void openExternal(PPR_PATCH_REPO)}>
                  {"drakmor/ppr-patch"}
                </button>
              </p>
            )}
          </section>
        ))}
        <div className="pt-4">
          <PayloadSourcesSection />
        </div>
      </div>
      {storeDialog}
      {usbWizardOpen && (
        <UsbAutoloaderModal
          catalog={catalog}
          inventoryById={inventoryById}
          onClose={() => setUsbWizardOpen(false)}
        />
      )}
    </div>
  );
}

function groupTitle(tr: ReturnType<typeof useTr>, id: CatalogGroupId): string {
  switch (id) {
    case "start":
      return tr("payloads_group_start", undefined, "Start here, in this order");
    case "kstuff":
      return tr("payloads_group_kstuff", undefined, "Other kstuff versions (load only one kstuff)");
    case "enablers":
      return tr("payloads_group_enablers", undefined, "All-in-one enablers (load only one)");
    case "games":
      return tr("payloads_group_games", undefined, "Games and saves");
    case "boot":
      return tr("payloads_group_boot", undefined, "Load payloads automatically");
    case "online":
      return tr("payloads_group_online", undefined, "Remote Play and recording");
    case "files":
      return tr("payloads_group_files", undefined, "File transfer and launchers");
    case "dev":
      return tr("payloads_group_dev", undefined, "For developers");
    default:
      return tr("payloads_group_other", undefined, "Other");
  }
}

/** Whether Payload Manager loads `p` at boot; null when its boot list could not be read. */
function bootOf(pm: Extract<PmOverview, { present: true }>, p: PmStoredPayload | undefined): boolean | null {
  if (!p || !pm.autoload) return null;
  return pm.autoload.enabled && listedEntry(pm.autoload.list, p) !== null;
}

/** One payload: its name, what it is for and which version is where, with the one thing to do
 *  next. Its description and its other versions open under it; the rest is behind ⋯. */
function PayloadRow({
  info,
  local,
  update,
  pm,
  busy,
  bootBusy,
  error,
  onDownload,
  onSend,
  onStore,
  onRemoveFromPm,
  onBoot,
  onRollback,
  onRemoveDownload,
  onOpenHomepage,
}: {
  info: PayloadInfo;
  /** The copy on this computer, if any. */
  local: PayloadLocalEntry | undefined;
  /** What the last check for updates said about it. */
  update: PayloadUpdateRow | undefined;
  /** Null when the console's Payload Manager does not answer. */
  pm: { stored: { version: string; ours: boolean } | null; boot: boolean | null } | null;
  busy: boolean;
  /** Some row's boot entry is being written (the list is one file). */
  bootBusy: boolean;
  error: string | undefined;
  onDownload: (tag?: string, file?: string) => void;
  onSend: () => void;
  onStore: () => void;
  onRemoveFromPm: () => void;
  onBoot: () => void;
  onRollback: () => void;
  onRemoveDownload: () => void;
  onOpenHomepage: () => void;
}) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  const text = catalogText(tr, info);
  const detailsId = `payload-details-${info.id}`;
  // A payload of a list added long ago has no releases to read (PayloadSources.tsx has the rest).
  const downloadable = !info.is_custom && !info.source_id && downloadsHere();
  const newer = local && downloadable && update?.update_available ? update.latest_version : null;
  const stored = pm?.stored ?? null;
  const pmBehind = !!(local && stored?.ours && tagIsNewer(local.version, stored.version));
  const menu: OverflowMenuItem[] = [
    ...(downloadable
      ? [{ label: tr("payloads_other_versions", undefined, "Other versions…"), onSelect: () => setOpen(true) }]
      : []),
    ...(local && pm && !stored
      ? [{ label: tr("payloads_pm_add", undefined, "Add to Payload Manager"), onSelect: onStore, disabled: busy }]
      : []),
    ...(stored && pm?.boot !== null
      ? [
          {
            label: pm?.boot
              ? tr("pm_autoload_remove", undefined, "Don't load at boot")
              : tr("pm_autoload_add", undefined, "Load at boot"),
            onSelect: onBoot,
            disabled: busy || bootBusy,
          },
        ]
      : []),
    ...(stored
      ? [{ label: tr("pm_remove", undefined, "Remove from Payload Manager"), onSelect: onRemoveFromPm, disabled: busy }]
      : []),
    ...(info.homepage
      ? [{ label: tr("payloads_project_page", undefined, "Project page"), onSelect: onOpenHomepage, separator: true }]
      : []),
    ...(local && downloadable && update?.previous_version
      ? [
          {
            label: tr("pu_rollback", { version: update.previous_version }, `Roll back to ${update.previous_version}`),
            onSelect: onRollback,
            disabled: busy,
          },
        ]
      : []),
    ...(local && downloadable
      ? [
          {
            label: tr("payloads_delete_download", undefined, "Delete from this computer"),
            onSelect: onRemoveDownload,
            disabled: busy,
            destructive: true,
            separator: true,
          },
        ]
      : []),
  ];
  return (
    <li data-testid={`payload-row-${info.id}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
        {/* Floor the text's width to min(100%,14rem), so at a large text size the buttons wrap onto
            a new line instead of squeezing the name to one letter a line. */}
        <button
          type="button"
          className="flex min-w-[min(100%,14rem)] flex-1 items-center gap-2.5 text-start"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={detailsId}
        >
          <ChevronRight
            size={14}
            aria-hidden
            className={`shrink-0 text-[var(--color-muted)] transition-transform ${open ? "rotate-90" : "rtl:rotate-180"}`}
          />
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="text-sm font-medium">{info.display_name}</span>
              {local?.version && <span className="text-xs text-[var(--color-muted)]">{local.version}</span>}
              {stored && (
                <span className="inline-flex items-center gap-1 text-xs text-[var(--color-good)]">
                  <CheckCircle2 size={11} aria-hidden />
                  {pm?.boot
                    ? tr("payloads_in_pm_boot", undefined, "In Payload Manager, loads at boot")
                    : tr("payloads_in_pm", undefined, "In Payload Manager")}
                </span>
              )}
            </span>
            <span className="block text-xs text-[var(--color-muted)]">{text.role}</span>
          </span>
        </button>
        <div className="flex flex-wrap items-center gap-2">
          {!local && downloadable && (
            <Button variant="secondary" size="sm" leftIcon={<Download size={12} />} onClick={() => onDownload()} loading={busy}>
              {tr("payloads_download", undefined, "Download")}
            </Button>
          )}
          {!local && !downloadable && info.homepage && (
            <Button variant="secondary" size="sm" leftIcon={<ExternalLink size={12} />} onClick={onOpenHomepage}>
              {tr("payloads_project_page", undefined, "Project page")}
            </Button>
          )}
          {newer && (
            <Button variant="primary" size="sm" leftIcon={<RefreshCw size={12} />} onClick={() => onDownload()} loading={busy}>
              {tr("payloads_update_to", { version: newer }, `Update to ${newer}`)}
            </Button>
          )}
          {local && !newer && pm && (!stored || pmBehind) && (
            <Button variant="secondary" size="sm" leftIcon={<PackagePlus size={12} />} onClick={onStore} disabled={busy}>
              {stored
                ? tr("payloads_pm_update", undefined, "Update in Payload Manager")
                : tr("payloads_pm_add", undefined, "Add to Payload Manager")}
            </Button>
          )}
          {local && (
            <Button
              variant={newer ? "secondary" : "primary"}
              size="sm"
              leftIcon={<Send size={12} />}
              onClick={onSend}
              disabled={busy}
            >
              {tr("payloads_send_now", undefined, "Send")}
            </Button>
          )}
          <OverflowMenu items={menu} ariaLabel={tr("pm_row_more", { name: info.display_name }, `More for ${info.display_name}`)} />
        </div>
      </div>
      {open && (
        <div id={detailsId} className="space-y-3 px-4 pb-3 ps-[2.625rem]">
          <p className="max-w-3xl text-xs leading-relaxed">{text.description}</p>
          {downloadable && <PayloadVersions id={info.id} have={local?.version ?? null} haveFile={local?.file_name} busy={busy} onDownload={onDownload} />}
        </div>
      )}
      {error && (
        <div className="mx-4 mb-3 flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs text-[var(--color-muted)]">
          <AlertTriangle size={11} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
    </li>
  );
}

/** How many versions show before "Show all". */
const VERSIONS_SHOWN = 5;

/** A payload's releases, pre-releases included, each with its download. Read when opened. */
function PayloadVersions({
  id,
  have,
  haveFile,
  busy,
  onDownload,
}: {
  id: string;
  /** The version on this computer, if any. */
  have: string | null;
  /** Which of that release's files it is, when known. */
  haveFile?: string;
  busy: boolean;
  onDownload: (tag: string, file?: string) => void;
}) {
  const tr = useTr();
  const [list, setList] = useState<PayloadVersion[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let live = true;
    payloadVersions(id)
      .then((l) => live && setList(l))
      .catch((e) => live && setFailed(e instanceof PayloadSourceError ? sourceProblemText(tr, e.problem) : String(e)));
    return () => {
      live = false;
    };
    // Read once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (failed) return <p className="text-xs text-[var(--color-muted)]">{failed}</p>;
  if (!list) {
    return (
      <p className="flex items-center gap-2 text-xs text-[var(--color-muted)]">
        <Spinner size={12} /> {tr("payloads_versions_loading", undefined, "Reading versions…")}
      </p>
    );
  }
  if (list.length === 0) {
    return <p className="text-xs text-[var(--color-muted)]">{tr("payloads_versions_none", undefined, "Its project lists no file to download.")}</p>;
  }
  const shown = all ? list : list.slice(0, VERSIONS_SHOWN);
  // The file here, by its own name: a release can have one per firmware (#1379). A copy from before
  // its name was kept is the usual one, the first.
  const hereOf = (v: PayloadVersion) =>
    haveFile ? v.files.find((f) => f.name === haveFile) : v.files[0];
  return (
    <div data-testid={`payload-versions-${id}`}>
      <h3 className="mb-1 text-xs font-semibold">{tr("payloads_versions", undefined, "Versions")}</h3>
      <ul className="divide-y divide-[var(--color-border)]">
        {shown.map((v, i) => (
          <li key={`${v.tag}-${i}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs">
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-medium">{v.tag}</span>
              {v.prerelease && (
                <Badge tone="warn" variant="outline">
                  {tr("payloads_prerelease", undefined, "Pre-release")}
                </Badge>
              )}
              <span className="text-[var(--color-muted)]">{v.published_at.slice(0, 10)}</span>
            </span>
            <span className="flex flex-wrap items-center gap-2">
              {v.tag === have && (
                <span className="inline-flex items-center gap-1 text-[var(--color-good)]">
                  <CheckCircle2 size={11} aria-hidden />
                  {tr("payloads_on_this_computer", undefined, "On this computer")}
                  {v.files.length > 1 && hereOf(v)?.name && <span>· {hereOf(v)?.name}</span>}
                </span>
              )}
              {v.files.filter((f) => v.tag !== have || f !== hereOf(v)).map((f) => (
                <Button
                  key={f.name}
                  variant="ghost"
                  size="sm"
                  leftIcon={<Download size={11} />}
                  disabled={busy}
                  onClick={() => onDownload(v.tag, f.name)}
                  title={`${f.name} · ${formatBytes(f.size)}`}
                >
                  {v.files.length > 1 ? f.name : tr("payloads_download", undefined, "Download")}
                </Button>
              ))}
            </span>
          </li>
        ))}
      </ul>
      {list.length > VERSIONS_SHOWN && !all && (
        <button type="button" className="mt-1 text-xs underline" onClick={() => setAll(true)}>
          {tr("payloads_versions_all", { count: list.length }, `Show all ${list.length}`)}
        </button>
      )}
    </div>
  );
}
