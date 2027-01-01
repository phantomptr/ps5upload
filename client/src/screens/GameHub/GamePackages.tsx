import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Trash2 } from "lucide-react";
import {
  Badge,
  BrowseButton,
  Button,
  OverflowMenu,
  Spinner,
  type OverflowMenuItem,
} from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { invoke } from "../../lib/invokeLogged";
import { consoleCanUninstallAddon, consoleUninstallAddon } from "../../api/addonUninstall";
import {
  pkgMetadataConsole,
  pkgScanExternal,
  type ExternalPkg,
  type PkgConsoleMetadata,
} from "../../api/ps5";
import type { GameView } from "../../api/games";
import { hostOf, transferAddr } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { gamePath } from "../../lib/gamePage";
import { useTr } from "../../state/lang";
import { useInstallSettingsStore } from "../../state/installSettings";
import { pushNotification } from "../../state/notifications";
import { pkgLibraryStore, usePkgLibrary } from "../../state/pkgLibrary";
import { installKey, installStatesBySource, useUploadQueueStore } from "../../state/uploadQueue";
import {
  addonRows,
  foundPackages,
  sourceKinds,
  sourceRequest,
  updateRows,
  type AddonRow,
  type PackageSource,
  type UpdateRow,
} from "./addonSources";
import { installOffers } from "./collectionInstall";
import { installStagedPkg, stagedPkgAction } from "./installStaged";
import { judgePicked, type PickedHeader } from "./pickedPackage";
import type { InstalledAddon } from "./installedAddons";
import { deletePackageFile } from "./deletePackageFile";
import { verifiedInstallKeys, versionWithVerified, withVerifiedAddons } from "./verifiedInstalls";
import { gameVersion } from "../../lib/versionNumbers";

type Tr = ReturnType<typeof useTr>;

/** The last drive scan for each game on each console this session (`host\u0000titleId`). A
 *  scan walks the USB / extended drives folder by folder on the console, so opening the tab
 *  again uses it; `scan()` scans again. */
const driveScans = new Map<string, ExternalPkg[]>();
const scanKey = (host: string, titleId: string) =>
  `${hostOf(host)}\u0000${titleId.toUpperCase()}`;

function ofTitle(all: ExternalPkg[], titleId: string): ExternalPkg[] {
  const id = titleId.toUpperCase();
  // The scan's title id comes from the file name; a file named otherwise is read below only
  // when it has none, so a package of this game under any name still counts.
  return all.filter((p) => !p.titleId || p.titleId.toUpperCase() === id);
}

/**
 * The `.pkg` files on the console's USB / extended drives that belong to `titleId`, with their
 * headers read. The first time the tab opens for a game this session it scans, only while "scan
 * drives automatically" is on (the same setting Upload & Install follows); after that it uses
 * that scan until `scan()`.
 */
function useDrivePackages(host: string | null, titleId: string) {
  const autoScan = useInstallSettingsStore((s) => s.autoScanExternal);
  const [pkgs, setPkgs] = useState<ExternalPkg[]>([]);
  const [meta, setMeta] = useState<Record<string, PkgConsoleMetadata>>({});
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useRef<Set<string>>(new Set());

  async function scan() {
    if (!host?.trim()) return;
    setScanning(true);
    try {
      // This game's packages only: the engine skips hidden folders and game folders, which
      // hold none (the whole scan, Upload & Install's, still goes everywhere).
      const all = await pkgScanExternal(transferAddr(host), titleId);
      driveScans.set(scanKey(host, titleId), all);
      setPkgs(ofTitle(all, titleId));
      setError(null);
    } catch (e) {
      setPkgs([]);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setScanned(true);
      setScanning(false);
    }
  }

  useEffect(() => {
    setPkgs([]);
    setMeta({});
    setScanned(false);
    read.current = new Set();
    if (!host?.trim()) return;
    const before = driveScans.get(scanKey(host, titleId));
    if (before) {
      setPkgs(ofTitle(before, titleId));
      setScanned(true);
    } else if (autoScan) void scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, titleId, autoScan]);

  // The scan leaves the content ID, kind and version empty: read each header, one at a time.
  useEffect(() => {
    if (!host?.trim()) return;
    let cancelled = false;
    void (async () => {
      for (const p of pkgs) {
        if (cancelled) return;
        if (read.current.has(p.path)) continue;
        read.current.add(p.path);
        const m = await pkgMetadataConsole(transferAddr(host), p.path, p.size);
        if (cancelled) {
          // Read again on the next pass, or this file never gets its header (a rescan
          // cancels the pass under way).
          read.current.delete(p.path);
          return;
        }
        if (m) setMeta((prev) => ({ ...prev, [p.path]: m }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pkgs, host]);

  /** A file that was deleted: gone from the list without another scan. */
  const forget = (path: string) => {
    if (!host) return;
    const key = scanKey(host, titleId);
    driveScans.set(key, (driveScans.get(key) ?? []).filter((p) => p.path !== path));
    setPkgs((prev) => prev.filter((p) => p.path !== path));
  };

  return { pkgs, meta, scanning, scanned, error, scan, autoScan, forget };
}

function whereLabel(tr: Tr, s: PackageSource): string {
  switch (s.kind) {
    case "console":
      return tr("game_pkgs_src_console", { drive: s.drive }, "the PS5's {drive}");
    case "library":
      return tr("game_pkgs_src_library", undefined, "PS5Upload's library");
    case "computer":
      return tr("game_pkgs_src_computer", undefined, "this computer");
  }
}

function kindLabel(tr: Tr, k: PackageSource["kind"]): string {
  switch (k) {
    case "console":
      return tr("game_pkgs_on_console", undefined, "PS5 drive");
    case "library":
      return tr("game_pkgs_on_library", undefined, "PS5Upload's library");
    case "computer":
      return tr("game_pkgs_on_computer", undefined, "this computer");
  }
}

/** "Package on: PS5 drive, this computer". */
function OnLine({ sources }: { sources: PackageSource[] }) {
  const tr = useTr();
  if (sources.length === 0) return null;
  return (
    <span>
      ·{" "}
      {tr(
        "game_pkgs_on",
        { where: sourceKinds(sources).map((k) => kindLabel(tr, k)).join(", ") },
        "package on: {where}",
      )}
    </span>
  );
}

/**
 * The Add-ons / Updates tab body: every add-on (or update) of the game with whether the console
 * has it, and every package file that installs it, merged by content ID (add-ons) or version
 * (updates) so one file found in three places is one row.
 */
export function GamePackages({
  titleId,
  title,
  host,
  view,
  kind,
  installed,
  inventoryReady,
  onUninstalled,
  onInstallsDone,
  readSince,
}: {
  titleId: string;
  title: string;
  host: string;
  view: GameView | null;
  kind: "addons" | "updates";
  /** The add-ons the console has (Add-ons tab); ignored for Updates. */
  installed: InstalledAddon[];
  /** The console's add-ons were read (or Updates, which needs no read). */
  inventoryReady: boolean;
  /** An add-on was removed from the console (Add-ons tab): drop it from what was read. */
  onUninstalled?: (addon: InstalledAddon) => void;
  /** An install of one of this tab's packages left the console queue (installed or failed):
   *  read the console again, or the row keeps saying what it said before the install. */
  onInstallsDone?: () => void;
  /** When `installed` (or, for Updates, the page's view) was read (ms): an install the engine
   *  confirmed after it counts as installed until a read shows it. */
  readSince?: number;
}) {
  const tr = useTr();
  const drives = useDrivePackages(host, titleId);
  const library = usePkgLibrary(host, (s) => s.entries);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const { confirm, dialog } = useConfirm();
  // Whether this console's helper can remove an add-on: older helpers cannot, so no menu item.
  const [canUninstall, setCanUninstall] = useState(false);
  useEffect(() => {
    if (kind !== "addons" || !host.trim()) return;
    let cancelled = false;
    void consoleCanUninstallAddon(host).then((ok) => {
      if (!cancelled) setCanUninstall(ok);
    });
    return () => {
      cancelled = true;
    };
  }, [host, kind]);
  const consoleEntry = view?.consoles.find((c) => c.host === hostOf(host));
  // Unknown (no read of this console yet) counts as installed: the question is a warning, not a
  // gate, and asking it on a guess would be noise.
  const baseInstalled = consoleEntry?.installed ?? true;

  const found = useMemo(
    () =>
      foundPackages(titleId, {
        external: drives.pkgs,
        meta: drives.meta,
        library: library ?? [],
        copies: view?.copies ?? [],
      }),
    [titleId, drives.pkgs, drives.meta, library, view?.copies],
  );
  // The tab was opened at: the page's view is no older than this.
  const [openedAt] = useState(() => Date.now());
  const since = readSince || openedAt;
  // Each package file's install in the console queue, however it was started (this tab, the
  // Overview, Upload & Install). A string, so a progress tick does not re-render the tab.
  // Files picked by hand count too, though no list has them.
  const [pickedKeys, setPickedKeys] = useState<readonly string[]>([]);
  const mine = useMemo(
    () => new Set([...found.map((f) => installKey(sourceRequest(f.source))), ...pickedKeys]),
    [found, pickedKeys],
  );
  const queueKey = useUploadQueueStore((s) =>
    [...installStatesBySource(s.items, host)]
      .filter(([k]) => mine.has(k))
      .map(([k, v]) => `${k}\u0000${v}`)
      .sort()
      .join("\n"),
  );
  const queued = useMemo(() => {
    const m = new Map<string, "queued" | "installing">();
    for (const line of queueKey ? queueKey.split("\n") : []) {
      const [k, v] = line.split("\u0000");
      m.set(k, v as "queued" | "installing");
    }
    return m;
  }, [queueKey]);
  // An install that left the queue changed what the console has: read it again.
  const wasQueued = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const before = wasQueued.current;
    wasQueued.current = new Set(queued.keys());
    if ([...before].some((k) => !queued.has(k))) onInstallsDone?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued]);
  const queueState = (s: PackageSource) => queued.get(installKey(sourceRequest(s)));
  // This tab's installs the engine confirmed on the console after the last read: the engine
  // checked the console at the end of the install, so the row says Installed at once rather
  // than Install again until the read under way comes back (17-25 s on a busy PS5).
  const verifiedKey = useUploadQueueStore((s) =>
    [...verifiedInstallKeys(s.items, host, since)]
      .filter((k) => mine.has(k))
      .sort()
      .join("\n"),
  );
  const verified = useMemo(
    () => new Set(verifiedKey ? verifiedKey.split("\n") : []),
    [verifiedKey],
  );
  const addons = useMemo(
    () => addonRows(withVerifiedAddons(installed, found, verified), found),
    [installed, found, verified],
  );
  const consoleVersion = versionWithVerified(
    consoleEntry?.installed ? (consoleEntry.version ?? null) : null,
    found,
    verified,
  );
  // Cheap enough to work out on each render (a handful of rows).
  const updates = updateRows(found, consoleVersion);

  const whatUpdate = tr("pkglib.addon.update", undefined, "update");
  const confirmWithoutBase = (s: PackageSource) =>
    confirm({
      title: tr("pkglib.baseMissing.title", undefined, "Base game isn't installed"),
      message:
        s.kind === "library" && s.entry.platform !== "ps5"
          ? tr(
              "pkglib.baseMissing.body",
              { kind: whatUpdate, id: titleId },
              `This ${whatUpdate} is for ${titleId}, but its base game isn't installed on the PS5. Sony's installer will accept it, but nothing installs until the base game is on the console — install the base first.`,
            )
          : tr(
              "pkglib.baseMissing.bodyPs5",
              { kind: whatUpdate, id: titleId },
              `This ${whatUpdate} is for ${titleId}, but its base game isn't installed on the PS5. Some PS5 updates carry the whole app and install on their own; if this one can't, the PS5 will say so.`,
            ),
      confirmLabel: tr("pkglib.baseMissing.installAnyway", undefined, "Install anyway"),
    });

  /** Install one file. An update asks first when the base game is not on the console; an add-on
   *  never does (it installs into its own folder, #924). */
  async function install(s: PackageSource, isUpdate: boolean) {
    if (sourceBusy(s)) return;
    if (s.kind === "library") {
      await installStagedPkg({
        host,
        entry: s.entry,
        baseInstalled: baseInstalled || !isUpdate,
        confirmWithoutBase: () => confirmWithoutBase(s),
      });
      return;
    }
    if (isUpdate && !baseInstalled && !(await confirmWithoutBase(s))) return;
    if (s.kind === "computer") {
      installOffers(hostOf(host), [{ game: { title }, offer: s.offer }]);
      pushNotification(
        "info",
        tr("collection.queued", { n: 1 }, "{n} packages queued for install"),
        { link: gamePath(titleId) },
      );
      return;
    }
    setBusy((b) => new Set(b).add(s.path));
    try {
      const r = await pkgLibraryStore(host).getState().installExternal(s.pkg, host);
      if (!r.ok)
        pushNotification(
          "error",
          tr(
            "game_pkgs_install_failed",
            { error: r.message ?? "" },
            "Install failed: {error}",
          ),
        );
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        n.delete(s.path);
        return n;
      });
    }
  }

  /** Remove an installed add-on from the console, after asking: its package files stay. */
  async function uninstall(a: InstalledAddon) {
    const key = `addon:${a.label}`;
    if (busy.has(key)) return;
    const ok = await confirm({
      title: tr("game_addon_uninstall_title", { name: a.name }, "Delete {name} from the PS5?"),
      message: tr(
        "game_addon_uninstall_body",
        undefined,
        "The PS5 removes this add-on as Settings > Storage does. Its package files are not touched, so it can be installed again from them.",
      ),
      confirmLabel: tr("game_addon_uninstall", undefined, "Delete from PS5"),
      destructive: true,
    });
    if (!ok) return;
    setBusy((b) => new Set(b).add(key));
    try {
      const r = await consoleUninstallAddon(host, titleId, a.label);
      if (r.ok) {
        pushNotification(
          "success",
          tr("game_addon_uninstalled", { name: a.name }, "{name} was deleted from the PS5"),
          { link: gamePath(titleId) },
        );
        onUninstalled?.(a);
      } else {
        pushNotification(
          "error",
          tr(
            "game_addon_uninstall_failed",
            { name: a.name, reason: r.rc ? `${r.reason} (${r.rc})` : r.reason },
            "Couldn't delete {name} from the PS5: {reason}",
          ),
        );
      }
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        n.delete(key);
        return n;
      });
    }
  }

  /** Where a file's install is: waiting in the console queue, running, or neither. A library
   *  file also counts its own status (an install the queue has not taken yet). */
  const sourcePhase = (s: PackageSource): "queued" | "installing" | null => {
    const q = queueState(s);
    if (q) return q;
    if (s.kind === "library" && stagedPkgAction(s.entry) === "busy")
      return s.entry.status === "installing" ? "installing" : "queued";
    return busy.has(s.path) ? "installing" : null;
  };
  const sourceBusy = (s: PackageSource) => sourcePhase(s) !== null;

  function menuItems(
    sources: PackageSource[],
    again: boolean,
    isUpdate: boolean,
    showVersion: boolean,
  ): OverflowMenuItem[] {
    return sources.map((s) => {
      const where = whereLabel(tr, s);
      const label = again
        ? tr("game_pkgs_reinstall_from", { where }, "Reinstall from {where}")
        : tr("game_pkgs_install_from", { where }, "Install from {where}");
      return {
        label: showVersion && s.version ? `${label} · v${gameVersion(s.version)}` : label,
        description: s.path,
        disabled: sourceBusy(s),
        loading: busy.has(s.path),
        onSelect: () => void install(s, isUpdate),
      };
    });
  }

  /** Delete the row's package files on the PS5's drives, one item a file. */
  const deleteItems = (sources: PackageSource[]): OverflowMenuItem[] =>
    sources
      .filter((s) => s.kind === "console")
      .map((s, i) => ({
        label: tr("game_pkgs_delete_file", undefined, "Delete the package file…"),
        description: s.path,
        icon: <Trash2 size={13} />,
        destructive: true,
        separator: i === 0,
        disabled: sourceBusy(s),
        testId: "game-pkg-delete",
        onSelect: () =>
          void deletePackageFile(host, s, confirm, tr).then((gone) => {
            if (gone) drives.forget(s.path);
          }),
      }));

  const differentVersions = (sources: PackageSource[]) =>
    new Set(sources.map((s) => s.version)).size > 1;

  /** The row's buttons: Install from the nearest newest file when the console lacks it, and a
   *  menu of every file (Reinstall from … when it has it). */
  function actions(
    sources: PackageSource[],
    again: boolean,
    isUpdate: boolean,
    removeItems: OverflowMenuItem[] = [],
  ) {
    const extra = [...removeItems, ...deleteItems(sources)];
    if (sources.length === 0 && extra.length === 0) return null;
    const first = sources[0];
    // Any of the row's files on its way in (an install from the ⋯ menu too): the row says so.
    const phase = sources.map(sourcePhase).find((p) => p !== null) ?? null;
    const phaseBadge = phase && (
      <Badge tone="neutral" variant="soft">
        {phase === "installing"
          ? tr("pkglib.installing", undefined, "Installing…")
          : tr("collection.badge_queued", undefined, "Queued")}
      </Badge>
    );
    return (
      <div className="flex shrink-0 items-center gap-2">
        {again && phaseBadge}
        {!again &&
          first &&
          (phase ? (
            phaseBadge
          ) : (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Download size={13} />}
              title={whereLabel(tr, first)}
              onClick={() => void install(first, isUpdate)}
            >
              {tr("pkglib.install", undefined, "Install")}
            </Button>
          ))}
        {((again && sources.length > 0) || sources.length > 1 || extra.length > 0) && (
          <OverflowMenu
            items={[...menuItems(sources, again, isUpdate, differentVersions(sources)), ...extra]}
            ariaLabel={tr("game_pkgs_more", undefined, "More install options")}
          />
        )}
      </div>
    );
  }

  // A package anywhere on this computer or a saved server, picked by hand: only the game folders
  // are looked through, so an update in Downloads was in no list here.
  const [reading, setReading] = useState(false);
  const [pickNote, setPickNote] = useState<string | null>(null);
  async function installPicked(path: string) {
    setPickNote(null);
    setReading(true);
    try {
      const picked = judgePicked(
        path,
        await invoke<PickedHeader>("pkg_metadata_split", { path }),
        titleId,
        consoleVersion,
      );
      if (picked.ok) {
        const { offer } = picked;
        const source: PackageSource = { kind: "computer", version: offer.version, size: offer.size_bytes, path, offer };
        setPickedKeys((k) => [...k, installKey(sourceRequest(source))]);
        await install(source, offer.category === "gp");
      } else if (picked.why === "not-newer") {
        setPickNote(
          tr(
            "game_pkgs_pick_not_newer",
            { version: gameVersion(picked.version), have: gameVersion(picked.have) },
            "That file is update v{version}, and this PS5 has v{have}. Nothing was queued.",
          ),
        );
      } else if (picked.why === "base") {
        setPickNote(
          tr(
            "game_pkgs_pick_base",
            undefined,
            "That file is the game itself, not an update or add-on. Install it from Upload & Install.",
          ),
        );
      } else {
        setPickNote(
          picked.name
            ? tr("game_pkgs_pick_other", { name: picked.name }, "That file is for another game: {name}. Nothing was queued.")
            : tr("game_pkgs_pick_unknown", undefined, "That file doesn't say which game it is for. Nothing was queued."),
        );
      }
    } catch (e) {
      setPickNote(
        tr("game_pkgs_pick_unreadable", { error: humanizeCaught(e) }, "Couldn't read that package: {error}"),
      );
    } finally {
      setReading(false);
    }
  }
  const pickLine = (
    <div className="mt-3" data-testid="game-pkgs-pick">
      <BrowseButton
        purpose="install-package"
        mode="file"
        remote
        busy={reading}
        disabled={reading}
        filters={[{ name: "PlayStation Package", extensions: ["pkg", "fpkg"] }]}
        label={
          kind === "updates"
            ? tr("game_pkgs_pick_update", undefined, "Choose an update file…")
            : tr("game_pkgs_pick_addon", undefined, "Choose an add-on file…")
        }
        onPick={(path) => void installPicked(path)}
      />
      {pickNote && (
        <p className="mt-2 text-xs text-[var(--color-warn)]" role="alert">
          {pickNote}
        </p>
      )}
    </div>
  );

  const drivesLine = (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
      {drives.scanning ? (
        <>
          <Spinner size={12} />
          {tr("game_pkgs_scanning", undefined, "Checking the PS5's drives…")}
        </>
      ) : drives.error ? (
        <span>
          {tr(
            "game_pkgs_scan_failed",
            { error: drives.error },
            "Couldn't check the PS5's drives: {error}",
          )}
        </span>
      ) : !drives.scanned ? (
        <span>
          {tr(
            "game_pkgs_not_scanned",
            undefined,
            "The PS5's USB and extended drives weren't checked (scanning them automatically is off).",
          )}
        </span>
      ) : null}
      {!drives.scanning && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void drives.scan()}
          data-testid="game-pkgs-scan"
        >
          {drives.scanned
            ? tr("pkglib.external.rescan", undefined, "Refresh")
            : tr("game_pkgs_scan", undefined, "Check the PS5's drives")}
        </Button>
      )}
    </div>
  );

  const rowMeta = (bits: (string | null | false | undefined)[]) =>
    bits.filter(Boolean).map((b, i) => (
      <span key={i} className={i === 0 ? "truncate font-mono" : undefined}>
        {i > 0 ? "· " : ""}
        {b}
      </span>
    ));

  if (kind === "updates") {
    const have = consoleVersion;
    return (
      <section data-testid="game-update-packages">
        {dialog}
        <p className="mb-2 text-xs text-[var(--color-muted)]">
          {have
            ? tr("game_pkgs_console_version", { version: gameVersion(have) }, "On this PS5: v{version}")
            : !consoleEntry
              ? null
              : !consoleEntry.installed
                ? tr("game_pkgs_console_no_game", undefined, "The game isn't installed on this PS5.")
                : tr("game_pkgs_console_version_unknown", undefined, "The PS5 didn't report the installed version.")}
        </p>
        {updates.length === 0 ? (
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "game_pkgs_updates_none_v2",
              undefined,
              "No update packages for this game on the PS5's drives, in PS5Upload's library or in your game folders.",
            )}
          </p>
        ) : (
          <ul className="divide-y divide-[var(--color-border)]">
            {updates.map((u: UpdateRow) => (
              <li
                key={u.version || u.sources[0].path}
                className="flex items-center justify-between gap-4 py-2"
                data-testid="game-update-row"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    <span className="font-mono">
                      {u.version ? `v${gameVersion(u.version)}` : u.sources[0].path.split("/").pop()}
                    </span>
                    {u.state === "installed" && (
                      <Badge tone="good" variant="soft">
                        {tr("game_hub_installed", undefined, "Installed")}
                      </Badge>
                    )}
                    {u.state === "older" && (
                      <Badge tone="neutral" variant="soft">
                        {tr("game_pkgs_older", undefined, "Older than installed")}
                      </Badge>
                    )}
                  </div>
                  <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-[var(--color-muted)]">
                    {u.sources[0].size > 0 && <span>{formatBytes(u.sources[0].size)}</span>}
                    <OnLine sources={u.sources} />
                  </div>
                </div>
                {actions(u.sources, u.state === "installed" || u.state === "older", true)}
              </li>
            ))}
          </ul>
        )}
        {pickLine}
        {drivesLine}
      </section>
    );
  }

  const addonRow = (a: AddonRow, again: boolean) => {
    const inst = again && canUninstall ? a.installed : null;
    return (
    <li
      key={a.label}
      className="flex items-center justify-between gap-4 py-2"
      data-testid={again ? "game-installed-addon" : "game-missing-addon"}
    >
      <div className="min-w-0">
        <div className="truncate text-sm font-medium">{a.name}</div>
        <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-[var(--color-muted)]">
          {rowMeta([
            a.label,
            (a.installed?.size ?? a.sources[0]?.size ?? 0) > 0 &&
              formatBytes(a.installed?.size ?? a.sources[0].size),
            a.installed?.drive,
          ])}
          <OnLine sources={a.sources} />
        </div>
      </div>
      {actions(
        a.sources,
        again,
        false,
        inst
          ? [
              {
                label: tr("game_addon_uninstall", undefined, "Delete from PS5"),
                icon: <Trash2 size={13} />,
                destructive: true,
                separator: a.sources.length > 0,
                loading: busy.has(`addon:${a.label}`),
                disabled: busy.has(`addon:${a.label}`),
                testId: "game-addon-uninstall",
                onSelect: () => void uninstall(inst),
              },
            ]
          : [],
      )}
    </li>
    );
  };

  return (
    <>
      {dialog}
      {inventoryReady && addons.installed.length > 0 && (
        <ul
          className="mb-2 divide-y divide-[var(--color-border)]"
          data-testid="game-installed-addons-list"
        >
          {addons.installed.map((a) => addonRow(a, true))}
        </ul>
      )}
      <section
        className="mt-3 border-t border-[var(--color-border)] pt-3"
        data-testid="game-missing-addons"
      >
        <h3 className="mb-2 text-xs font-semibold text-[var(--color-muted)]">
          {tr("game_pkgs_missing", undefined, "Not installed")}
        </h3>
        {!inventoryReady ? null : addons.missing.length === 0 ? (
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "game_pkgs_missing_none_v2",
              undefined,
              "No other add-ons for this game on the PS5's drives, in PS5Upload's library or in your game folders.",
            )}
          </p>
        ) : (
          <ul className="divide-y divide-[var(--color-border)]">
            {addons.missing.map((a) => addonRow(a, false))}
          </ul>
        )}
        {pickLine}
        {drivesLine}
      </section>
    </>
  );
}
