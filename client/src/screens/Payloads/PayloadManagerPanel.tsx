import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Play,
  Plus,
  RefreshCw,
  Search,
  Skull,
} from "lucide-react";

import {
  Badge,
  Button,
  Callout,
  ErrorCard,
  Input,
  OverflowMenu,
  Spinner,
  Toggle,
} from "../../components";
import type { OverflowMenuItem } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import {
  autoloadKey,
  autoloadKeys,
  listedEntry,
  pmDelete,
  pmLaunch,
  pmOverview,
  pmSetAutoload,
  pmStore,
  pmStoreBytes,
  type PmOverview,
  type PmStoreResult,
  type PmStoredPayload,
} from "../../api/payloadManager";
import {
  payloadsCatalog,
  payloadsLocalInventory,
  payloadsReleases,
  type PayloadInfo,
  type PayloadLocalEntry,
  type PayloadReleaseInfo,
} from "../../api/ps5";
import { downloadPayload, downloadsHere } from "../../api/payloadDownloads";
import { hostOf } from "../../lib/addr";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { defaultRelease } from "../../lib/payloadVersions";
import {
  catalogueMatch,
  forgetPmStore,
  isRepoManaged,
  pmRecords,
  pmUpdateFor,
  recordPmStore,
} from "../../lib/pmUpdates";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { withConsolePrefix } from "../../state/roster";
import { humanizeCaught } from "../../lib/humanizeError";
import {
  listsHelper,
  loadBootRecord,
  storedHelper,
} from "../../lib/helperAtBoot";
import {
  turnOffHelperAtBoot,
  turnOnHelperAtBoot,
} from "../../state/helperAtBootRuntime";
import { pmViewKey, usePmView, usePmViewStore } from "./hub/pmViewStore";

/** Move `name` within an autoload list, keeping pauses (`!ms`) where they are. */
export function moveEntry(list: string[], name: string, dir: -1 | 1): string[] {
  const i = list.indexOf(name);
  if (i < 0) return list;
  const names = list
    .map((e, idx) => ({ e, idx }))
    .filter((x) => !x.e.startsWith("!"));
  const pos = names.findIndex((x) => x.idx === i);
  const swapWith = names[pos + dir];
  if (!swapWith) return list;
  const out = [...list];
  out[i] = swapWith.e;
  out[swapWith.idx] = name;
  return out;
}

/** A saved payload that is running right now, as "On your PS5" matched it to its process. */
export interface PmRunning {
  pid: number;
  memoryMib: number;
  /** PS5Upload's own helper (it can't be stopped from here). */
  ours: boolean;
  /** Stop offered (the card's flow: confirm, then kill). */
  canStop: boolean;
  busy: boolean;
  onStop: () => void;
  /** What the console can't tell apart (kstuff's builds), as the card listed them. */
  variants: string[];
  /** Its web page, when it serves one. */
  webUrl: string | null;
  /** Anything else the card showed under its line (Kraken Mount's update note). */
  note?: ReactNode;
  /** The "On your PS5" card this row stands in for, so a link to that card finds the row. */
  cardId?: string;
}

/** Which part of the panel to show. "On your PS5" lists the saved payloads as the tab's main
 *  list ("saved") and keeps Payload Manager's own settings in its card's Manage ("settings"). */
export type PmPanelPart = "saved" | "settings";

/** Boot-list entries that name no payload Payload Manager lists (a file deleted since, or one
 *  on a USB stick that isn't plugged in), with their place in the boot order (1-based, pauses
 *  not counted). Without this they would be invisible, and still take a boot number. */
export function unmatchedBootEntries(
  list: readonly string[],
  payloads: ReadonlyArray<Pick<PmStoredPayload, "slot" | "filename" | "path">>,
): Array<{ entry: string; n: number }> {
  const known = new Set(payloads.flatMap((p) => autoloadKeys(p)));
  return list
    .filter((e) => !e.startsWith("!"))
    .map((entry, i) => ({ entry, n: i + 1 }))
    .filter(({ entry }) => !known.has(entry));
}

/** The saved list gets a box to narrow it once it is longer than this: a list this short is read
 *  at a glance. */
export const SAVED_FILTER_MIN = 8;

/** The saved payloads that `query` names: every word of it found, in any order and any case, in
 *  the payload's name, file name, path, version or source. An empty query keeps them all. */
export function filterSaved<
  T extends Pick<
    PmStoredPayload,
    "name" | "filename" | "path" | "version" | "source"
  >,
>(payloads: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...payloads];
  return payloads.filter((p) => {
    const hay = [p.name, p.filename, p.path, p.version, p.source]
      .join("\n")
      .toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** The payloads stored in the console's Payload Manager (:8084): launch, delete, and the
 *  boot autoload list. Storing into it is on the Catalog tab's cards. `running` (by stored
 *  path) marks the ones running now, with their pid and Stop. `onChanged` runs after a
 *  change here (launch, delete, store, boot list), so what runs is read again. `part` picks the
 *  saved list or the settings (boot list, helper at boot, adding a payload). */
const SAVED_LIST = "grid gap-1.5";

/** What the saved list shows before its first render: the overview "On your PS5" read. */
function sharedView(part: PmPanelPart, host: string): PmOverview | null {
  return part === "saved"
    ? (usePmViewStore.getState().byHost[pmViewKey(host)] ?? null)
    : null;
}

export default function PayloadManagerPanel({
  running,
  onChanged,
  part,
}: {
  running?: Readonly<Record<string, PmRunning>>;
  onChanged?: () => void;
  part: PmPanelPart;
}) {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const { confirm, dialog } = useConfirm();
  // The saved list starts from the overview "On your PS5" already read for this console.
  const [view, setView] = useState<PmOverview | null>(() =>
    sharedView(part, host),
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  /** The catalogue's current release for each payload this app stored here (native builds:
   *  the catalogue talks to GitHub from the app). */
  const [latest, setLatest] = useState<
    Record<string, PayloadReleaseInfo | null>
  >({});
  /** Catalogue payloads downloaded to this computer (native builds), to store or match. */
  const [inventory, setInventory] = useState<PayloadLocalEntry[]>([]);
  const [catalog, setCatalog] = useState<PayloadInfo[]>([]);
  /** What the box above a long saved list holds. */
  const [query, setQuery] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  /** Ids whose newest release was asked for on this console. */
  const asked = useRef(new Set<string>());

  // Another console's answer is not this one's: a slow reply from the console picked before
  // must not fill this one's list.
  const genRef = useRef(0);
  const refresh = useCallback(async () => {
    const h = host.trim();
    if (!h) return;
    const gen = genRef.current;
    setLoading(true);
    setError(null);
    try {
      const v = await pmOverview(h);
      if (gen === genRef.current) {
        setView(v);
        usePmViewStore.getState().put(h, v);
      }
    } catch (e) {
      if (gen === genRef.current) setError(humanizeCaught(e));
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [host]);

  useEffect(() => {
    genRef.current++;
    setView(sharedView(part, host));
    setLatest({});
    asked.current.clear();
    // The saved list goes by the overview "On your PS5" reads on each refresh: a second read
    // of its own at the same moment can fail against Payload Manager's one-at-a-time server,
    // and its error then hid the whole list while the tab still counted it.
    if (part !== "saved") void refresh();
  }, [refresh, part, host]);

  // "On your PS5" reads the same overview on each refresh: a newer one replaces this, and
  // an answer clears an earlier failed read.
  const shared = usePmView(host);
  useEffect(() => {
    if (!shared) return;
    setView((cur) => (cur === shared ? cur : shared));
    setError(null);
  }, [shared]);

  const present = !!view?.present;
  useEffect(() => {
    if (!present) return;
    let live = true;
    payloadsLocalInventory()
      .then((v) => live && setInventory(v))
      .catch(() => undefined);
    payloadsCatalog()
      .then((v) => live && setCatalog(v))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [present]);

  useEffect(() => {
    if (!view?.present) return;
    // Only what this app stored has a known version to compare. Each id is asked once per
    // console: the answers it fills are not what it waits on.
    const ids = new Set(
      Object.values(pmRecords(hostOf(host))).map((r) => r.id),
    );
    const gen = genRef.current;
    for (const id of ids) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      payloadsReleases(id)
        .then(
          (list) =>
            gen === genRef.current &&
            setLatest((m) => ({ ...m, [id]: defaultRelease(list) })),
        )
        .catch(
          () =>
            gen === genRef.current && setLatest((m) => ({ ...m, [id]: null })),
        );
    }
  }, [view, host]);

  const run = async (
    key: string,
    work: () => Promise<void>,
    failTitle: string,
  ) => {
    setBusy(key);
    try {
      await work();
      await refresh();
      onChanged?.();
    } catch (e) {
      pushNotification("error", withConsolePrefix(host, failTitle), {
        body: humanizeCaught(e),
      });
    } finally {
      setBusy(null);
    }
  };

  const launch = (p: PmStoredPayload) =>
    run(
      `launch:${p.path}`,
      async () => {
        await pmLaunch(host, p.path);
        pushNotification(
          "success",
          withConsolePrefix(
            host,
            tr("pm_launched", { name: p.filename }, `Launched ${p.filename}`),
          ),
          {
            body: tr(
              "pm_launched_body",
              undefined,
              "Check the PS5 for its notification.",
            ),
          },
        );
      },
      tr(
        "pm_launch_failed",
        { name: p.filename },
        `Couldn't launch ${p.filename}`,
      ),
    );

  const remove = async (p: PmStoredPayload) => {
    const ok = await confirm({
      title: tr(
        "pm_delete_confirm_title",
        { name: p.filename },
        `Delete ${p.filename} from Payload Manager?`,
      ),
      message: tr(
        "pm_delete_confirm_body_v2",
        undefined,
        "The stored file and its details are removed from the console. Files on this computer aren't touched.",
      ),
      confirmLabel: tr("delete", undefined, "Delete"),
      destructive: true,
    });
    if (!ok) return;
    await run(
      `delete:${p.path}`,
      () => pmDelete(host, p.filename),
      tr(
        "pm_delete_failed",
        { name: p.filename },
        `Couldn't delete ${p.filename}`,
      ),
    );
  };

  /** Stores under `filename`, asking first when Payload Manager already has that folder
   *  (storing into it removes the folder's other files). False when the user said no. */
  const storeConfirmed = async (
    filename: string,
    store: (confirmed: boolean) => Promise<PmStoreResult>,
    quiet = false,
  ): Promise<boolean> => {
    let r = await store(false);
    if (!r.stored) {
      const ok = await confirm({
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
        confirmLabel: tr(
          "payloads_pm_store",
          undefined,
          "Store in Payload Manager",
        ),
        destructive: true,
      });
      if (!ok) return false;
      r = await store(true);
      if (!r.stored) return false;
    }
    if (!quiet)
      pushNotification(
        "success",
        withConsolePrefix(
          host,
          tr(
            "payloads_pm_stored_title",
            { name: filename },
            `Stored ${filename} in Payload Manager`,
          ),
        ),
      );
    return true;
  };

  /** A payload file picked on this computer (any build: the bytes go to the engine). */
  const addLocal = (file: File) =>
    run(
      "add:local",
      async () => {
        const bytes = await file.arrayBuffer();
        const h = hostOf(host);
        if (
          await storeConfirmed(file.name, (c) =>
            pmStoreBytes(h, file.name, bytes, c),
          )
        ) {
          // Not a catalogue payload: no update tracking for it.
          forgetPmStore(h, file.name);
        }
      },
      tr(
        "pm_add_failed",
        { name: file.name },
        `Couldn't store ${file.name} in Payload Manager`,
      ),
    );

  /** Downloads payload `id` (release `tag`, or the newest) and puts it in stored `p`'s place. */
  const update = (p: PmStoredPayload, id: string, tag?: string) =>
    run(
      `update:${p.path}`,
      async () => {
        const d = await downloadPayload(id, tag);
        const h = hostOf(host);
        const filename = d.path.split(/[\\/]/).pop() || p.filename;
        // Its own folder: the copy it replaces is the one being updated.
        const r = await pmStore(h, filename, d.path, true);
        if (!r.stored) return;
        if (filename !== p.filename) forgetPmStore(h, p.filename);
        recordPmStore(h, filename, id, d.version);
        pushNotification(
          "success",
          withConsolePrefix(host, tr("pm_updated", { name: nameOf(id), version: d.version }, `${nameOf(id)} is now ${d.version} in Payload Manager`)),
        );
      },
      tr("pm_update_failed", { name: p.name || p.filename }, `Couldn't update ${p.name || p.filename}`),
    );

  const setAutoload = (enabled: boolean, list: string[]) =>
    run(
      "autoload",
      async () => {
        await pmSetAutoload(host, enabled, list);
      },
      tr("pm_autoload_failed", undefined, "Couldn't update the autoload list"),
    );

  /** "Load the PS5Upload helper at boot" (lib/helperAtBoot). */
  const setHelperAtBoot = (on: boolean) =>
    run(
      "helper-boot",
      async () => {
        if (!on) {
          await turnOffHelperAtBoot(host);
          return;
        }
        const done = await turnOnHelperAtBoot(
          host,
          (folder) =>
            confirm({
              title: tr(
                "payloads_pm_store_confirm_title",
                { folder },
                `Replace Payload Manager's "${folder}" folder?`,
              ),
              message: tr(
                "payloads_pm_store_confirm_other",
                { folder },
                `Payload Manager already has a "${folder}" folder. Storing into it removes the other files there (an older version, usually).`,
              ),
              confirmLabel: tr(
                "payloads_pm_store",
                undefined,
                "Store in Payload Manager",
              ),
              destructive: true,
            }),
          () =>
            confirm({
              title: tr(
                "helper_boot_list_off_title",
                undefined,
                "Payload Manager's boot list is off",
              ),
              message: tr(
                "helper_boot_list_off_confirm",
                undefined,
                "While its boot list is off, Payload Manager starts nothing at boot, the helper included. Turn it on?",
              ),
              confirmLabel: tr(
                "helper_boot_turn_on_list",
                undefined,
                "Turn on the boot list",
              ),
            }),
        );
        if (done)
          pushNotification(
            "success",
            withConsolePrefix(
              host,
              tr(
                "helper_boot_on_title",
                undefined,
                "The helper now loads at boot",
              ),
            ),
          );
      },
      tr(
        "helper_boot_failed",
        undefined,
        "Couldn't change whether the helper loads at boot",
      ),
    );

  if (!host.trim()) {
    return (
      <ErrorCard
        title={tr(
          "payloads_no_host",
          undefined,
          "No PS5 host set. Connect on the Connection screen first.",
        )}
      />
    );
  }
  if (error) {
    return (
      <ErrorCard
        title={tr(
          "pm_error_title",
          undefined,
          "Couldn't reach Payload Manager",
        )}
        detail={error}
        onRetry={() => void refresh()}
      />
    );
  }
  if (!view) {
    return (
      <div className="flex items-center gap-2 text-sm text-[var(--color-muted)]">
        <Spinner size={14} />
        {tr("pm_probing", undefined, "Looking for Payload Manager on the PS5…")}
      </div>
    );
  }
  if (!view.present) {
    // The saved list is shown only while Payload Manager answers; its card explains the rest.
    if (part === "saved") return null;
    return (
      <Callout
        tone="info"
        title={tr(
          "pm_absent_title",
          undefined,
          "Payload Manager isn't running on this PS5",
        )}
      >
        {tr(
          "pm_absent_body_v3",
          undefined,
          "Payload Manager (itsPLK) keeps payloads on the console and can load them at boot. Download it in the Library and send it, or start it on the PS5, then come back here.",
        )}
        <p className="mt-1">
          {tr(
            "helper_boot_needs_pm",
            undefined,
            "Loading the PS5Upload helper at boot needs Payload Manager: it is what starts the helper when the PS5 starts.",
          )}
        </p>
      </Callout>
    );
  }

  const autoload = view.autoload;
  const helperCopy = storedHelper(view.payloads);
  const helperListed = listsHelper(autoload, helperCopy);
  const bootRecord = loadBootRecord(host);
  // On here and stored, but not in the list right now: the next connection puts it back.
  const helperOn = helperListed || (!!bootRecord && !!helperCopy);
  const inList = (p: PmStoredPayload) =>
    listedEntry(autoload?.list, p) !== null;
  const stored = view.payloads.filter((p) =>
    p.path.startsWith("/data/pldmgr/"),
  );
  const onUsb = view.payloads.filter(
    (p) => !p.path.startsWith("/data/pldmgr/"),
  );
  // Only against a list read in full: otherwise every entry would look like it names nothing.
  const unmatched =
    autoload && !view.payloadsError
      ? unmatchedBootEntries(autoload.list, view.payloads)
      : [];

  const records = pmRecords(hostOf(host));
  const nameOf = (id: string) =>
    catalog.find((c) => c.id === id)?.display_name ?? id;
  /** What the tab says about a stored copy: a newer release of the catalogue payload this app
   *  stored there (updated from Payloads › Library), or for one stored by
   *  hand, which catalogue payload it is (Payload Manager keeps no version for it). */
  const offerFor = (p: PmStoredPayload) => {
    const recorded = isRepoManaged(p) ? undefined : records[p.filename];
    if (!downloadsHere()) return { recorded, matchId: null, to: null };
    const matchId = recorded ? null : catalogueMatch(p, inventory, catalog);
    const to = recorded ? pmUpdateFor(recorded, latest[recorded.id]) : null;
    return { recorded, matchId, to };
  };
  const row = (p: PmStoredPayload) => {
    const { recorded, matchId, to } = offerFor(p);
    // The catalogue payload this is, when the app stored it or its file name says so.
    const updateId = downloadsHere() ? (recorded?.id ?? matchId) : null;
    const listed = inList(p);
    // The entry that names it now (slot, file name or path), else the one to add.
    const key = listedEntry(autoload?.list, p) ?? autoloadKey(p);
    const keys = autoloadKeys(p);
    const order = autoload
      ? autoload.list.filter((e) => !e.startsWith("!"))
      : [];
    const pos = order.indexOf(key);
    // The helper's own entry goes through "Load the PS5Upload helper at boot", so taking it
    // out here is the switch turned off, not something the next connection undoes.
    const isHelper = !!helperCopy && p.path === helperCopy.path;
    const live = running?.[p.path];
    const toggleBoot = () => {
      if (!autoload) return;
      void (isHelper
        ? setHelperAtBoot(!listed)
        : setAutoload(
            autoload.enabled,
            listed
              ? autoload.list.filter((e) => !keys.includes(e))
              : [...autoload.list, key],
          ));
    };
      // The name and its state on one line, the main action as one button (Stop for one that
      // runs, else Launch), the rest behind ⋯: the same on every screen.
      const stop = live?.canStop ? live : null;
      const more: OverflowMenuItem[] = [
        // What runs, for telling it apart in the process list: nothing to press.
        ...(live
          ? [
              {
                label: tr(
                  "hub_running_detail",
                  { name: p.filename, pid: live.pid, mb: live.memoryMib.toFixed(1) },
                  `${p.filename} · pid ${live.pid} · ${live.memoryMib.toFixed(1)} MB`,
                ),
                onSelect: () => undefined,
                disabled: true,
              },
            ]
          : []),
        ...(live?.webUrl
          ? [
              {
                label: tr("hub_open_page", undefined, "Open web page"),
                onSelect: () => void openExternalUrl(live.webUrl!),
              },
            ]
          : []),
        ...(autoload
          ? [
              {
                label: listed
                  ? tr("pm_autoload_remove", undefined, "Don't load at boot")
                  : tr("pm_autoload_add", undefined, "Load at boot"),
                onSelect: toggleBoot,
                disabled: busy !== null,
              },
            ]
          : []),
        ...(autoload && listed
          ? [
              {
                label: tr("pm_autoload_earlier", undefined, "Load earlier"),
                onSelect: () =>
                  void setAutoload(
                    autoload.enabled,
                    moveEntry(autoload.list, key, -1),
                  ),
                disabled: busy !== null || pos <= 0,
              },
              {
                label: tr("pm_autoload_later", undefined, "Load later"),
                onSelect: () =>
                  void setAutoload(
                    autoload.enabled,
                    moveEntry(autoload.list, key, 1),
                  ),
                disabled: busy !== null || pos >= order.length - 1,
              },
            ]
          : []),
        ...(updateId && !to
          ? [
              {
                label: tr("pm_replace_newest", { name: nameOf(updateId) }, `Replace with the newest ${nameOf(updateId)}`),
                onSelect: () => void update(p, updateId),
                disabled: busy !== null,
              },
            ]
          : []),
        ...(stop
          ? [
              {
                label: tr("pm_launch", undefined, "Launch"),
                onSelect: () => void launch(p),
                disabled: busy !== null || !!live?.busy,
              },
            ]
          : []),
        ...(p.path.startsWith("/data/pldmgr/")
          ? [
              {
                label: tr("pm_remove", undefined, "Remove from Payload Manager"),
                onSelect: () => void remove(p),
                disabled: busy !== null || !!live?.busy,
                destructive: true,
                separator: true,
              },
            ]
          : []),
      ];
      return (
        <li
          key={p.path}
          data-pm-card={live?.cardId}
          data-compact=""
          className="flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] py-1.5 ps-3 pe-1.5 text-sm"
        >
          <div
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5"
            data-testid="pm-row-text"
          >
            {/* A long file name takes the lines it needs, and keeps its own order in a
                right-to-left language. */}
            <span
              className="min-w-0 font-medium [overflow-wrap:anywhere]"
              data-testid="pm-row-name"
              title={p.path}
            >
              <bdi>{p.name || p.filename}</bdi>
            </span>
            {(p.version || recorded?.tag) && (
              <span className="text-xs text-[var(--color-muted)]">{p.version || recorded?.tag}</span>
            )}
            {live && (
              <Badge tone="good" dot>
                {tr("hub_state_running", undefined, "Running")}
              </Badge>
            )}
            {listed && autoload && (
              <Badge tone="good" variant="outline">
                {tr("pm_autoload_badge", { n: pos + 1 }, `boot #${pos + 1}`)}
              </Badge>
            )}
            {live && (live.variants.length > 1 || live.note) && (
              <div className="basis-full text-xs text-[var(--color-muted)]">
                {live.variants.length > 1 && (
                  <div>
                    {tr(
                      "hub_variants",
                      { names: live.variants.join(", ") },
                      `One of: ${live.variants.join(", ")} — the console can't tell which.`,
                    )}
                  </div>
                )}
                {live.note}
              </div>
            )}
          </div>
          {to && updateId && (
            <Button
              variant="primary"
              size="sm"
              className="shrink-0"
              leftIcon={<RefreshCw size={12} />}
              loading={busy === `update:${p.path}`}
              disabled={busy !== null}
              onClick={() => void update(p, updateId, to.tag)}
            >
              {tr("payloads_update_to", { version: to.tag }, `Update to ${to.tag}`)}
            </Button>
          )}
          {stop ? (
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0"
              leftIcon={<Skull size={12} />}
              disabled={stop.busy}
              onClick={stop.onStop}
            >
              {tr("hub_stop", undefined, "Stop")}
            </Button>
          ) : (
            <Button
              variant={live || to ? "secondary" : "primary"}
              size="sm"
              className="shrink-0"
              leftIcon={
                busy === `launch:${p.path}` ? (
                  <Spinner size={12} tone="inherit" />
                ) : (
                  <Play size={12} />
                )
              }
              disabled={busy !== null || !!live?.busy}
              onClick={() => void launch(p)}
            >
              {tr("pm_launch", undefined, "Launch")}
            </Button>
          )}
          <OverflowMenu
            items={more}
            ariaLabel={tr(
              "pm_row_more",
              { name: p.filename },
              `More for ${p.filename}`,
            )}
            triggerClassName="h-10 w-10 shrink-0 justify-center px-0"
          />
        </li>
      );
  };

  if (part === "saved") {
    const all = stored.length + onUsb.length;
    // The box shows for a long list only; a query typed before the list got short is dropped.
    const filterable = all > SAVED_FILTER_MIN;
    const q = filterable ? query.trim() : "";
    const shownStored = filterSaved(stored, q);
    const shownUsb = filterSaved(onUsb, q);
    const shown = shownStored.length + shownUsb.length;
    return (
      <section className="space-y-2" data-testid="pm-saved-list">
        {dialog}
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
              {tr("pm_saved_header_v2", { n: all }, `Saved in Payload Manager · ${all}`)}
            </h3>
            <p className="mt-0.5 text-xs text-[var(--color-muted)]">
              {tr(
                "pm_saved_hint_v2",
                undefined,
                "These stay on the PS5. Use a payload's ⋯ menu to remove it or load it at boot.",
              )}
            </p>
          </div>
          <input
            ref={fileInput}
            type="file"
            accept=".elf,.bin"
            className="hidden"
            data-testid="pm-add-saved-file"
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              e.currentTarget.value = "";
              if (f) void addLocal(f);
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<Plus size={12} />}
            loading={busy === "add:local"}
            disabled={busy !== null}
            onClick={() => fileInput.current?.click()}
          >
            {tr("pm_add_file", undefined, "Add a file…")}
          </Button>
        </div>
        {view.payloadsError ? (
          <ErrorCard
            title={tr(
              "pm_list_failed",
              undefined,
              "Couldn't list the stored payloads",
            )}
            detail={view.payloadsError}
          />
        ) : all === 0 ? (
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "pm_saved_empty_v2",
              undefined,
              "Nothing is saved in Payload Manager yet. Add a file here, or a payload from the Library.",
            )}
          </p>
        ) : (
          <>
            {filterable && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <div className="w-full sm:w-64">
                  <Input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && query) {
                        e.preventDefault();
                        setQuery("");
                      }
                    }}
                    leftIcon={<Search size={14} />}
                    placeholder={tr(
                      "payloads_search_placeholder",
                      undefined,
                      "Search payloads…",
                    )}
                    aria-label={tr(
                      "payloads_search",
                      undefined,
                      "Search payloads",
                    )}
                    className="text-xs"
                    data-testid="pm-filter"
                  />
                </div>
                {/* Said aloud as it changes: the rows below are what is left. */}
                <span
                  className="text-xs text-[var(--color-muted)]"
                  aria-live="polite"
                  data-testid="pm-filter-count"
                >
                  {q
                    ? tr(
                        "cheats_filter_count",
                        { shown, total: all },
                        `${shown} of ${all}`,
                      )
                    : ""}
                </span>
              </div>
            )}
            {q && shown === 0 && (
              <p className="rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] p-4 text-center text-xs text-[var(--color-muted)]">
                {tr(
                  "payloads_search_no_match",
                  { query: q },
                  `No payloads match "${q}".`,
                )}
              </p>
            )}
            {shownStored.length > 0 && (
              <ul className={SAVED_LIST}>{shownStored.map(row)}</ul>
            )}
            {shownUsb.length > 0 && (
              <>
                <h4 className="pt-1 text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                  {tr(
                    "pm_usb_header",
                    { n: onUsb.length },
                    `On USB · ${onUsb.length}`,
                  )}
                </h4>
                <ul className={SAVED_LIST}>{shownUsb.map(row)}</ul>
              </>
            )}
          </>
        )}
      </section>
    );
  }

  return (
    <div className="space-y-5">
      {dialog}
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <div className="text-[var(--color-muted)]">
          {tr(
            "pm_detected",
            { version: view.version },
            `Payload Manager ${view.version} on the PS5`,
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={
            loading ? (
              <Spinner size={12} tone="inherit" />
            ) : (
              <RefreshCw size={12} />
            )
          }
          disabled={loading}
          onClick={() => void refresh()}
        >
          {tr("refresh", undefined, "Refresh")}
        </Button>
      </div>

      {autoload ? (
        <section className="surface-panel p-4">
          <Toggle
            checked={autoload.enabled}
            disabled={busy !== null}
            onChange={(on) => void setAutoload(on, autoload.list)}
            label={tr("pm_autoload_title", undefined, "Load payloads at boot")}
            hint={tr(
              "pm_autoload_hint",
              {
                n: autoload.list.filter((e) => !e.startsWith("!")).length,
                delay: autoload.delay_s,
              },
              `Payload Manager starts the marked payloads in order ${autoload.delay_s}s after the PS5 boots. ${autoload.list.filter((e) => !e.startsWith("!")).length} listed. Pauses between them are kept as set in Payload Manager.`,
            )}
          />
        </section>
      ) : (
        view.autoloadError && (
          <ErrorCard
            title={tr(
              "pm_autoload_read_failed",
              undefined,
              "Couldn't read the autoload list",
            )}
            detail={view.autoloadError}
          />
        )
      )}

      {autoload && (
        <section className="surface-panel space-y-2 p-4">
          <Toggle
            checked={helperOn}
            disabled={busy !== null}
            onChange={(on) => void setHelperAtBoot(on)}
            label={tr(
              "helper_boot_label",
              undefined,
              "Load the PS5Upload helper at boot",
            )}
            hint={tr(
              "helper_boot_hint",
              undefined,
              "Payload Manager starts the helper after everything above it in its boot list, so Minion and this app work after a restart with no PC. Each time this app connects it brings that copy up to its own helper and keeps the previous one; if a new copy does not start after a restart, the previous one is put back.",
            )}
          />
          {helperOn && !helperListed && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-[var(--color-warn)]">
                {tr(
                  "helper_boot_not_listed",
                  undefined,
                  "The helper is stored but not in Payload Manager's boot list. This app puts it back the next time it connects.",
                )}
              </p>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onClick={() => void setHelperAtBoot(true)}
              >
                {tr("pm_autoload_add", undefined, "Load at boot")}
              </Button>
            </div>
          )}
          {helperOn && !autoload.enabled && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-[var(--color-warn)]">
                {tr(
                  "helper_boot_list_off",
                  undefined,
                  "Payload Manager's boot list is turned off above, so nothing starts at boot until you turn it on.",
                )}
              </p>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onClick={() => void setAutoload(true, autoload.list)}
              >
                {tr(
                  "helper_boot_turn_on_list",
                  undefined,
                  "Turn on the boot list",
                )}
              </Button>
            </div>
          )}
          {helperListed && bootRecord?.badVersion && (
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "helper_boot_bad_version",
                { version: bootRecord.badVersion },
                `Helper ${bootRecord.badVersion} did not start at boot on this PS5, so the previous copy was put back. A newer app version tries again.`,
              )}
            </p>
          )}
        </section>
      )}

      {autoload && unmatched.length > 0 && (
        <section data-testid="pm-boot-unmatched">
          <header className="mb-1 text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
            {tr(
              "pm_boot_unmatched_header",
              { n: unmatched.length },
              `In the boot list, not found · ${unmatched.length}`,
            )}
          </header>
          <p className="mb-2 text-xs text-[var(--color-muted)]">
            {tr(
              "pm_boot_unmatched_hint_v2",
              undefined,
              "These boot-list entries name no payload under Your payloads: a file deleted since, or one on a USB stick that isn't plugged in.",
            )}
          </p>
          <ul className="grid gap-1.5">
            {unmatched.map(({ entry, n }) => (
              <li
                key={`${n}:${entry}`}
                className="flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-dashed border-[var(--glass-edge)] px-3.5 py-2 text-sm"
              >
                <span className="min-w-0 flex-1 break-all font-mono text-xs">
                  {entry}
                </span>
                <Badge tone="neutral" variant="outline">
                  {tr("pm_autoload_badge", { n }, `boot #${n}`)}
                </Badge>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void setAutoload(
                      autoload.enabled,
                      autoload.list.filter((e) => e !== entry),
                    )
                  }
                >
                  {tr("pm_autoload_remove", undefined, "Don't load at boot")}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
