import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { Archive, Check, Copy, Download, FileArchive, FolderOpen, FolderTree, Gamepad2, HardDrive, HousePlus, Layers, MapPin, Network, PackageOpen, RefreshCw, Search, ShieldCheck, Square, Trash2, Wrench, X } from "lucide-react";
import { formatBytes } from "../../lib/format";
import { ApiError, call } from "../api";
import { errorText, isDrive, volumeLabel, type Message, type Volume } from "../home/Home";
import { kindText } from "../files/pkg";
import { startFolderSize, type ListPage } from "../files/folderSize";
import { jobEndError, listShares, smbCallErrorText, watchSmbJob, type SmbJob } from "../files/smb";
import { loadFullImage, loadImage, useLazyImage } from "../games/covers";
import { assemble, installedAddonLabels, loadInfo, loadSources } from "../games/model";
import { onNavAction } from "../nav";
import type { SectionContext } from "../sections";
import { t } from "../strings";
import { RateLine } from "../ui/rate";
import { addToQueue, cancelQueued, dismissQueued, fetchQueue, installTaken, itemFor, queueChanged, stopsOnConsole, unfinished, useQueue, type Queue } from "../queue/queue";
import { useTitlesReload } from "../sync/titles";
import { ConsoleStopButton, itemLine } from "../queue/QueueList";
import { Modal } from "../ui/Modal";
import { useJobs } from "../home/useJobs";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { PkgNameView, usePkgName } from "../files/PkgNameField";
import {
  ALL_PLACES,
  compareVersions,
  copiesOf,
  fileLabel,
  entriesIn,
  dlcToInstall,
  gameSize,
  groupEntries,
  newestUpdate,
  placesOf,
  platformOf,
  sourcesToScan,
  type GameGroup,
  type Part,
  type Place,
  type PlatformFilter,
  type Role,
} from "./group";
import {
  CONSOLE_SOURCE,
  LIB_DIR,
  copyDest,
  displayName,
  entriesOf,
  readScan,
  startScan,
  type Entry,
  type LibScan,
  type LibSource,
} from "./model";
import {
  PAGE_SIZE,
  autoScanSources,
  badgeOf,
  addonLabel,
  cardVersion,
  filterShow,
  filterStorePlatform,
  installPlan,
  mergeStore,
  onConsole,
  partOffer,
  searchStore,
  setBackportUpdates,
  upgradeOf,
  type Badge,
  type InstalledTitle,
  type ShowFilter,
  type StoreGame,
} from "./store";
import { loadLibView, saveLibView, type LibView } from "./view";
import { careErrorText, loadBound, mountOf, unmountImage, type Bound, type SizeOf } from "./care";
import { careActions, CheckDialog, DuplicatesBox, MountDialog, OrganizeSheet, TrashSheet } from "./CareViews";
import { formatText } from "./formatText";
import { InstallHelpButtons, InstallHelpNote, InstallHelpStatus, useInstallHelpChoice } from "./InstallHelpViews";
import { cardSizeClass, type CardSize } from "../ui/cardSize";
import { archiveFolderName } from "../../lib/archiveName";

export type { InstalledTitle } from "./store";

/** A running scan, copy or install: what the page shows, and whether Stop can end it. */
interface Task {
  key: string;
  text: string;
  /** False once the console's installer has the package (or for a one-call task): no Stop. */
  stoppable: boolean;
}

/** A grid cover is drawn at this size: sharp on a 1080p TV card, still small in memory. */
export const CARD_PX = 320;

const iconPath = (icon: string) => `${LIB_DIR}/icons/${icon}`;
const loadIcon = (icon: string) => loadImage(`lib:${icon}@${CARD_PX}`, [iconPath(icon)], CARD_PX);
const noIcon = () => Promise.resolve(null);

/** An installed title's own icon: the cover of a copy the scan found none for (a disk image). */
const loadAppIcon = (titleId: string) => loadImage(`lib-app:${titleId}@${CARD_PX}`, [`/user/appmeta/${titleId}/icon0.png`], CARD_PX);
const appIconPath = (titleId: string) => `/user/appmeta/${titleId}/icon0.png`;

export function CardCover({ icon, titleId }: { icon: string; titleId: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const url = useLazyImage(icon || titleId, ref, icon ? loadIcon : titleId ? loadAppIcon : noIcon);
  return (
    <span ref={ref} className="cw-gcover" aria-hidden>
      {url ? <img src={url} alt="" /> : <Gamepad2 />}
    </span>
  );
}

/** The detail's cover at full size (icon0.png is 512 px), its object URL dropped on close. */
function BigCover({ icon, titleId }: { icon: string; titleId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!icon && !titleId) return;
    let live = true;
    let made: string | null = null;
    void loadFullImage(icon ? iconPath(icon) : appIconPath(titleId)).then((u) => {
      made = u;
      if (live) setUrl(u);
      else if (u) URL.revokeObjectURL(u);
    });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [icon, titleId]);
  return <span className="cw-libview-cover" aria-hidden>{url ? <img src={url} alt="" /> : <Gamepad2 />}</span>;
}

export function roleText(r: Role): string {
  if (r === "base") return kindText("game");
  if (r === "update") return kindText("patch");
  if (r === "backport") return t("cw_lib_role_backport");
  return kindText(r);
}

const platformText = (p: string) => (p === "ps4" ? "PS4" : p === "ps5" ? "PS5" : "");

/** A failed call or job as one line. */
const failText = (e: unknown) => smbCallErrorText(e) ?? errorText(e) ?? "";

/** A folder's counted size: running (bytes so far) or done. */
export interface FolderSize {
  bytes: number;
  done: boolean;
}

export interface LibraryViewProps {
  /** Games' Library / Installed switch, under the title. */
  switcher?: ReactNode;
  /** How big the cards are. */
  cards?: CardSize;
  /** Opens Files at its Network shares section (add, edit, remove: #994); hidden without Files. */
  onShares?: (() => void) | null;
  sources: LibSource[];
  scans: ReadonlyMap<string, LibScan | null>;
  loaded: boolean;
  query: string;
  /** Which place is shown (#1003): ALL_PLACES, a share, this console or one of its drives. */
  place?: string;
  /** PS4 games, PS5 games, or both. */
  platform?: PlatformFilter;
  onPlace?: (place: string) => void;
  onPlatform?: (platform: PlatformFilter) => void;
  task: Task | null;
  message: Message | null;
  /** The game whose detail is open (by group key), or null. */
  open: string | null;
  /** Null while they are read; empty when they could not be (or none is writable). */
  drives: Volume[] | null;
  /** The folder a copy just put on the console, for Register. */
  copied: { key: string; path: string } | null;
  /** This console's titles; null until read (or when they could not be). */
  installed: ReadonlyMap<string, InstalledTitle> | null;
  /** The console's firmware ("13.60"), for "needs a newer system software". */
  firmware: string | null;
  /** Folder sizes counted so far, by entry key. */
  sizes: ReadonlyMap<string, FolderSize>;
  onQuery: (q: string) => void;
  onScan: () => void;
  onStop: () => void;
  onOpen: (g: GameGroup | null) => void;
  /** Queue these installs, in this order (a game, then its update); asked after the confirm.
   *  `replace`: a full copy over the installed game, which is removed first (#1073). */
  /** `rename`: Name on the PS5 for the entry at its `at` (a package on a share, #1140). */
  onInstall: (entries: Entry[], replace?: boolean, rename?: ShareRename | null) => void;
  /** Installed, Not installed, Updates or all (#1073). */
  show?: ShowFilter;
  onShow?: (show: ShowFilter) => void;
  /** #1096: backported copies count as updates (off by default) and its toggle. */
  backportUpdates?: boolean;
  onBackportUpdates?: (on: boolean) => void;
  /** Open the installed game's own page (start, close, hide, uninstall); null without it. */
  onOpenInstalled?: ((titleId: string) => void) | null;
  /** What another device is installing on this console now (its install lock's label), or null. */
  installLock?: string | null;
  onCopy: (e: Entry, drive: string) => void;
  onRegister: (path: string, name: string) => void;
  /** The console's queue (#982): each part shows its own item, never another game's. */
  queue: Queue;
  onCancelQueued: (id: number) => void;
  /** Remove a failed item from the queue, so its old error leaves the part (#1096). */
  onDismissQueued?: (id: number) => void;
  /** The open game's installed add-ons, by label (#1096: their rows say Reinstall); null when not read. */
  addons?: { titleId: string; labels: ReadonlySet<string> } | null;
  /** Show the folder holding `path` in Files (null: Files cannot be opened from here). */
  onShowInFiles: ((path: string) => void) | null;
  /** Library care (R3/R4): what the console uses (null: not known, nothing is offered for removal). */
  bound?: Bound | null;
  /** Every volume, mounted images included (null while read). */
  volumes?: Volume[] | null;
  /** Copies moved to the trash or deleted: the grid forgets them until the next scan. */
  onRemoved?: (gone: Entry[]) => void;
  /** Files moved (organize, undo, a restore): the place under `root` is scanned again. */
  onCareChanged?: (root: string) => void;
  /** Opens a section (Files at an archive's extract, Convert for a compressed image); null: none. */
  onOpenSection?: ((id: string, params: Record<string, string>) => void) | null;
  /** An archive on a share: copied to `drive` and unpacked there, through the queue. */
  onCopyExtract?: (e: Entry, drive: string) => void;
  /** An image mounted or unmounted: the volumes are read again. */
  onMountChanged?: (text: string, error: boolean) => void;
}

/** The game's size with the folders counted so far; whether some are still uncounted. */
export function groupSize(g: GameGroup, sizes: ReadonlyMap<string, FolderSize>): { bytes: number; partial: boolean } {
  return gameSize(g.parts, sizes);
}

/** A copy's size as far as it is known (a folder's once counted), for duplicates. */
export function sizeOfIn(sizes: ReadonlyMap<string, FolderSize>): SizeOf {
  return (e) => {
    if (e.size > 0) return e.size;
    const c = sizes.get(e.key);
    return c?.done ? c.bytes : e.kind === "folder" ? null : 0;
  };
}

type CareAsk = { kind: "check" | "mount" | "copy-extract"; e: Entry };

const CARE_ICON = { check: ShieldCheck, mount: Archive, unmount: Archive, extract: FileArchive, "copy-extract": FileArchive, compress: PackageOpen } as const;
const CARE_LABEL = {
  check: "cw_check_go",
  mount: "cw_mount_go",
  unmount: "cw_mount_unmount",
  extract: "cw_lib_extract",
  "copy-extract": "cw_lib_copy_extract",
  compress: "cw_lib_compress",
} as const;

const parentOf = (path: string) => {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : path;
};

function PartRow({
  g,
  part,
  first,
  p,
  onCopyPick,
  onAskInstall,
  onCare,
}: {
  g: GameGroup;
  part: Part;
  first: boolean;
  p: LibraryViewProps;
  onCopyPick: (e: Entry) => void;
  onAskInstall: (ask: InstallAsk) => void;
  onCare: (a: ReturnType<typeof careActions>[number], e: Entry, mounted: string | null) => void;
}) {
  const e = part.entry;
  // A full copy of an installed game (#1073): a higher version replaces it, any other is refused.
  const inst = g.titleId ? (p.installed?.get(g.titleId) ?? null) : null;
  const offer = partOffer(part, inst);
  // #1096: this exact package is on the console already (Reinstall), or a newer version is
  const there = onConsole(part, inst, p.addons && p.addons.titleId === g.titleId ? p.addons.labels : null);
  // A scan or a registration holds the buttons; a copy or install of another game never does (#982).
  const busy = p.task !== null;
  const onShare = e.source !== CONSOLE_SOURCE;
  // This part's own item in the queue (its copy or install), and nobody else's.
  const found = itemFor(p.queue, e.key);
  // An old failure is not shown once the console has the package (it installed after all, or
  // again later): it stayed on the card for good, even after reopening the page (#1096).
  const item = found && found.state === "failed" && there !== null ? null : found;
  const queued = item != null && unfinished(item);
  const copiedTo = item?.kind === "copy" && item.state === "done" && e.kind === "folder" ? item.dest : null;
  const registerPath = !onShare && e.kind === "folder" ? e.path : (copiedTo ?? (p.copied?.key === e.key ? p.copied.path : null));
  const counted = p.sizes.get(e.key);
  const mounted = e.kind === "image" && e.source === CONSOLE_SOURCE ? mountOf(e.at, p.volumes ?? []) : null;
  const size = e.size > 0 ? formatBytes(e.size) : counted ? (counted.done ? formatBytes(counted.bytes) : t("cw_lib_size_counting", { size: formatBytes(counted.bytes) })) : "—";
  const meta = [e.version ? `v${e.version}` : "", size, e.sourceName].filter(Boolean).join(" · ");
  let n = 0;
  const def = () => (first && n++ === 0 ? "" : undefined);
  return (
    <li className="cw-libpart">
      <div className="cw-libpart-text">
        <span className="cw-libpart-tags">
          <span className={`cw-tag${part.role === "base" ? " is-on" : ""}`} data-role={part.role}>{roleText(part.role)}</span>
          {part.backport && part.role !== "backport" ? <span className="cw-tag">{t("cw_lib_role_backport")}</span> : null}
          <span className="cw-tag">{formatText(part.format)}</span>
          {part.role === "dlc" && e.title && e.title !== g.title ? <span className="cw-libpart-name">{e.title}</span> : null}
        </span>
        <span className="cw-libpart-meta">{meta}</span>
        <span className="cw-libpart-path cw-mono cw-dim">{e.path}</span>
        {item ? (
          <span className={`cw-libpart-meta${item.state === "failed" ? " cw-field-error" : ""}`} role="status" data-queue-state={item.state}>
            {itemLine(p.queue, item)}
            {item.state === "running" && !item.cancel ? (
              <RateLine id={item.job ? `q:${item.job}` : `q:${item.id}`} done={item.bytes_done} total={item.bytes_total} elapsedS={item.elapsed_s} prefix=" · " />
            ) : null}
          </span>
        ) : null}
        {item && item.state === "failed" && p.onDismissQueued ? (
          <button type="button" className="cw-focusable cw-button cw-libpart-dismiss" data-action="queue-dismiss" onClick={() => p.onDismissQueued?.(item.id)}>
            <X aria-hidden />
            <span>{t("cw_lib_dismiss")}</span>
          </button>
        ) : null}
        {item && installTaken(item) && !item.cancel && p.queue.consoleStop !== true ? (
          <span className="cw-libpart-meta cw-dim" data-queue-unstoppable="">
            {t("cw_queue_install_unstoppable")}
          </span>
        ) : null}
      </div>
      <span className="cw-libpart-actions">
        {queued && item && !item.cancel && !installTaken(item) ? (
          <button type="button" className="cw-focusable cw-button is-danger" data-nav-default={def()} data-action="queue-cancel" onClick={() => p.onCancelQueued(item.id)}>
            <Square aria-hidden />
            <span>{t(item.state === "running" ? "cw_lib_stop" : "cw_queue_remove")}</span>
          </button>
        ) : null}
        {queued && item && stopsOnConsole(p.queue, item) ? (
          <ConsoleStopButton id={item.id} className="cw-focusable cw-button is-danger" navDefault={def()} />
        ) : null}
        {e.kind === "pkg" && !queued ? (
          <button
            type="button"
            className="cw-focusable cw-button is-primary"
            data-nav-default={def()}
            disabled={busy}
            data-action={offer.kind === "replace" || offer.kind === "same" || there === "same" ? "lib-reinstall-part" : "lib-install-part"}
            onClick={() =>
              onAskInstall(
                offer.kind === "replace"
                  ? { entries: [e], replace: { from: offer.from } }
                  : offer.kind === "same"
                    ? { entries: [e], replace: { from: offer.version } }
                    : offer.kind === "installed"
                      ? { entries: [e], refused: offer.version }
                      : { entries: [e] },
              )
            }
          >
            <Download aria-hidden />
            <span>
              {offer.kind === "replace"
                ? t("cw_lib_reinstall_version", { version: offer.to })
                : offer.kind === "same" || there === "same"
                  ? t("cw_pkg_reinstall")
                  : t("cw_lib_install")}
            </span>
          </button>
        ) : null}
        {onShare && e.kind !== "pkg" && !queued ? (
          <button type="button" className="cw-focusable cw-button is-primary" data-nav-default={def()} disabled={busy} onClick={() => onCopyPick(e)}>
            <Copy aria-hidden />
            <span>{t("cw_lib_copy_here")}</span>
          </button>
        ) : null}
        {registerPath ? (
          <button type="button" className="cw-focusable cw-button" data-nav-default={def()} disabled={busy} onClick={() => p.onRegister(registerPath, displayName(e))}>
            <HousePlus aria-hidden />
            <span>{t("cw_lib_register")}</span>
          </button>
        ) : null}
        {careActions(e, mounted)
          .filter((a) => (a !== "extract" && a !== "compress") || p.onOpenSection)
          .map((a) => {
            const Icon = CARE_ICON[a];
            return (
              <button key={a} type="button" className="cw-focusable cw-button" data-nav-default={def()} data-care-action={a} disabled={busy} onClick={() => onCare(a, e, mounted)}>
                <Icon aria-hidden />
                <span>{t(CARE_LABEL[a])}</span>
              </button>
            );
          })}
        {p.onShowInFiles ? (
          <button type="button" className="cw-focusable cw-button" data-nav-default={def()} onClick={() => p.onShowInFiles?.(parentOf(e.at))}>
            <FolderOpen aria-hidden />
            <span>{t("cw_cleanup_show_in_files")}</span>
          </button>
        ) : null}
      </span>
    </li>
  );
}

/** Which drive a copy goes to. */
export function DrivePicker({ e, p, onClose, onPick }: { e: Entry; p: LibraryViewProps; onClose: () => void; onPick?: (drive: string) => void }) {
  return (
    <Modal label={t("cw_lib_copy_where")} className="cw-sheet" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_lib_copy_where")}</h2>
      <p className="cw-dim">{displayName(e)}</p>
      <div className="cw-sheet-items">
        {p.drives?.length ? (
          p.drives.map((d, i) => (
            <button
              key={d.path}
              type="button"
              className="cw-focusable cw-sheet-item"
              data-nav-default={i === 0 ? "" : undefined}
              onClick={() => {
                onClose();
                if (onPick) onPick(d.path);
                else p.onCopy(e, d.path);
              }}
            >
              <Copy aria-hidden />
              <span>{t("cw_lib_copy_to", { drive: `${volumeLabel(d)} (${formatBytes(d.free_bytes)})` })}</span>
            </button>
          ))
        ) : (
          <p className={p.drives ? "cw-field-error" : "cw-dim"}>{t(p.drives ? "cw_home_err_load_storage" : "cw_games_loading")}</p>
        )}
      </div>
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" onClick={onClose}>
          <X aria-hidden />
          <span>{t("cw_dialog_cancel")}</span>
        </button>
      </div>
    </Modal>
  );
}

/** Install all DLC asks about add-ons; every other list is a game, or a game and its update. */
const areAddons = (entries: readonly Entry[]) => entries.length > 2 || (entries.length > 1 && entries.some((e) => e.type === "dlc"));

/**
 * What the confirm before Install says (#1073): each package's name, version and size, in the
 * order they install (of several add-ons a few names, #1388), and where it goes. The console installs where its own install location is
 * set, and needs about the package's size free there (no copy is kept on the way).
 */
export function installConfirmText(entries: readonly Entry[]): string {
  const one = (e: Entry) =>
    t("cw_lib_confirm_item", { name: displayName(e), version: e.version || "?", size: e.size > 0 ? formatBytes(e.size) : "?" });
  const what = areAddons(entries)
    ? t("cw_lib_confirm_one", { item: someNames(entries.map(displayName)) })
    : entries.length > 1
      ? t("cw_lib_confirm_two", { base: one(entries[0]), update: one(entries[1]) })
      : t("cw_lib_confirm_one", { item: one(entries[0]) });
  const total = entries.reduce((n, e) => n + (e.size > 0 ? e.size : 0), 0);
  return `${what} ${t("cw_lib_confirm_where", { size: formatBytes(total) })}`;
}

/**
 * What the confirm before replacing the installed game says (#1073): what installs, then plainly
 * that the installed copy is removed first, saves are kept, and a failed install leaves no copy.
 */
export function replaceConfirmText(entry: Entry, from: string): string {
  return `${installConfirmText([entry])} ${t("cw_lib_replace_note", { version: from })}`;
}

/** Why a full copy is not installed over the installed game (the same or a lower version). */
export function alreadyInstalledText(version: string | null): string {
  return version ? t("cw_lib_err_installed_v", { version }) : t("cw_pkg_err_installed");
}

/** An Install press: what it would queue; `replace` over the installed version `from`; `refused`
 *  (set, even to null) when the game is installed already and this copy is not newer. */
export interface InstallAsk {
  entries: Entry[];
  replace?: { from: string };
  refused?: string | null;
}

/** Name on the PS5 for a package on a share (#1140): carried by its install, not written to the share. */
export interface ShareRename {
  at: string;
  name: string;
  all: boolean;
}

/** The package whose name Install offers to change (#1140): the first fake PS5 package, or PS4 one
 *  (#1170: the package itself says whether its name can change). The game's before an update's: an
 *  update is offered when no game is installed with it (#1318, a backport has a name of its own).
 *  Of several add-ons none: one name can't be for all of them (#1388). */
export function nameEntry(entries: readonly Entry[]): Entry | null {
  if (areAddons(entries)) return null;
  const named = entries.filter((e) => e.kind === "pkg" && (e.platform === "ps4" || (e.platform === "ps5" && e.fake)));
  return named.find((e) => e.type !== "patch") ?? named[0] ?? null;
}

/** The confirm before Install (#1073), with Name on the PS5 for a fake PS5 package (#1140): the name is
 *  changed in the package first, and when that fails the dialog stays, says why, and offers to
 *  install with the name it has. A computer that has the packages' share saved may offer to do the
 *  install instead: then that is the first choice, and the one focused, unless the install
 *  replaces the game (#1170). */
export function InstallConfirm({
  ask,
  onInstall,
  onCancel,
}: {
  ask: InstallAsk;
  onInstall: (entries: Entry[], replace: boolean, rename?: ShareRename | null) => void;
  onCancel: () => void;
}) {
  const named = nameEntry(ask.entries);
  const field = usePkgName(named?.at ?? null, failText);
  const first = ask.entries[0];
  // without the name change: nothing carried; with it, a share's package carries its name to the queue
  const plain = () => onInstall(ask.entries, !!ask.replace);
  const rename = named && field.shareRename ? { at: named.at, ...field.shareRename } : null;
  const go = () => onInstall(ask.entries, !!ask.replace, rename);
  const paths = ask.entries.map((e) => e.at);
  const through = useInstallHelpChoice(paths, onCancel);
  const waits = field.state.busy || (named != null && field.blocker != null);
  const focusThrough = !ask.replace;
  const own = ask.replace ? t("cw_lib_reinstall_version", { version: first.version || "?" }) : t("cw_lib_install");
  return (
    <ConfirmDialog
      title={ask.replace ? t("cw_pkg_reinstall_title", { name: displayName(first) }) : t("cw_lib_confirm_title")}
      body={ask.replace ? replaceConfirmText(first, ask.replace.from) : installConfirmText(ask.entries)}
      confirmLabel={through.offers.length ? t("cw_ihelp_here_button") : own}
      leadKey={through.offers.map((o) => o.engine).join(" ")}
      focusLead={focusThrough}
      lead={
        <InstallHelpButtons
          offers={through.offers}
          disabled={waits || through.busy}
          danger={!!ask.replace}
          focusFirst={focusThrough}
          onPick={(o) => through.pick(o, { paths, name: displayName(first), replace: !!ask.replace, rename })}
        />
      }
      danger={!!ask.replace}
      busy={waits || through.busy}
      altLabel={named && field.state.error && !field.state.busy ? t("cw_pkg_name_install_anyway") : undefined}
      onAlt={plain}
      onConfirm={() => {
        void field.apply().then((ok) => {
          if (ok) go();
        });
      }}
      onCancel={onCancel}
    >
      {named ? <PkgNameView path={named.at} field={field} /> : null}
      <InstallHelpNote offers={through.offers} error={through.error} />
    </ConfirmDialog>
  );
}

/** Runs `run` for `key` unless the last one for it is still on its way (a second press). */
export function oneAtATime(inFlight: Set<string>, key: string, run: () => Promise<void>): void {
  if (inFlight.has(key)) return;
  inFlight.add(key);
  void run().finally(() => inFlight.delete(key));
}

/** The game's full-screen detail: its cover, everything known about it, and each part with what can be done with it. */
function Detail({ g, p }: { g: GameGroup; p: LibraryViewProps }) {
  const [pick, setPick] = useState<Entry | null>(null);
  const [confirm, setConfirm] = useState<InstallAsk | null>(null);
  // An Install refused here (the game is installed already, #1073), shown with the messages.
  const [refused, setRefused] = useState<string | null>(null);
  const [care, setCare] = useState<CareAsk | null>(null);
  const sizeOf = useMemo(() => sizeOfIn(p.sizes), [p.sizes]);
  // Which add-ons are installed is read when the page opens: until then nobody knows what is missing.
  const addonsRead = p.addons === undefined || !g.titleId || p.addons?.titleId === g.titleId;
  // Every add-on package not queued yet, one copy each (#1096): one press for a game with many.
  const allDlc = useMemo(() => {
    const there = p.addons && p.addons.titleId === g.titleId ? p.addons.labels : null;
    return dlcToInstall(g.parts, (e) => {
      const item = itemFor(p.queue, e.key);
      if (item && unfinished(item)) return true;
      // Installed already (#1388). One whose install failed or was stopped may have left its folder.
      if (item?.state === "failed" || item?.state === "cancelled") return false;
      return there?.has(addonLabel(e.content_id)) ?? false;
    });
  }, [g.parts, g.titleId, p.queue, p.addons]);
  // Unmount stays on screen until the volumes are read again: a second press must not send it twice.
  const unmounting = useRef(new Set<string>());
  const onCare = (a: ReturnType<typeof careActions>[number], e: Entry, mounted: string | null) => {
    if (a === "check" || a === "mount" || a === "copy-extract") setCare({ kind: a, e });
    else if (a === "extract") {
      const i = e.at.lastIndexOf("/");
      p.onOpenSection?.("files", { path: e.at.slice(0, i) || "/", focus: e.at.slice(i + 1), ask: "extract" });
    } else if (a === "compress") p.onOpenSection?.("convert", { path: e.at, format: "ffpfsc" });
    else if (a === "unmount" && mounted)
      oneAtATime(unmounting.current, mounted, () =>
        unmountImage(mounted, e.at).then(
          () => p.onMountChanged?.(t("cw_mount_unmounted", { path: mounted }), false),
          (err: unknown) => p.onMountChanged?.(careErrorText(err, e.name) ?? failText(err) ?? String(err), true),
        ),
      );
  };
  const close = useCallback(() => p.onOpen(null), [p]);
  const inst = g.titleId ? p.installed?.get(g.titleId) : undefined;
  const here = { key: g.key, title: g.title, titleId: g.titleId, platform: platformOf(g), group: g, installed: inst ?? null };
  // "Install game + update" (not installed), "Install update" or "Reinstall with version b" (an
  // older version installed: its update, or a newer full copy that replaces it), #1073.
  const plan = p.installed ? installPlan(here) : [];
  const upgrade = p.installed ? upgradeOf(here) : null;
  const replacing = !!upgrade?.replace && plan.length === 1;
  const ask = (a: InstallAsk) => {
    if (a.refused !== undefined) {
      setRefused(alreadyInstalledText(a.refused));
      return;
    }
    setRefused(null);
    setConfirm(a);
  };
  const planQueued = plan.some((x) => {
    const it = itemFor(p.queue, x.entry.key);
    return it != null && unfinished(it);
  });
  const size = groupSize(g, p.sizes);
  // a PS4 title names a PS4 firmware: nothing to hold against this PS5's
  const ps5fw = g.platform !== "ps4" && p.firmware ? p.firmware : null;
  const newer = !!(g.fw && ps5fw && compareVersions(g.fw, ps5fw.replace(/[^0-9.]/g, "")) > 0);
  const rows: [string, string][] = [];
  if (g.titleId) rows.push([t("cw_games_info_title_id"), g.titleId]);
  rows.push([t("cw_games_info_size"), size.partial ? t("cw_lib_size_counting", { size: formatBytes(size.bytes) }) : formatBytes(size.bytes)]);
  if (g.fw) rows.push([t("cw_lib_info_fw"), ps5fw ? `${g.fw} · ${t("cw_lib_this_fw", { fw: ps5fw })}` : g.fw]);
  if (g.sdk) rows.push([t("cw_lib_info_sdk"), g.sdk]);
  rows.push([t("cw_lib_info_formats"), g.formats.map(formatText).join(", ")]);
  rows.push([t("cw_lib_info_source"), g.places.join(", ")]);
  let state: string;
  if (!p.installed || !g.titleId) state = "";
  else if (inst) state = inst.version ? t("cw_lib_installed_v", { version: inst.version }) : t("cw_lib_installed");
  else state = t("cw_lib_not_installed");
  return (
    <Modal label={g.title} className="cw-libview" onBack={close}>
      <button type="button" className="cw-focusable cw-button cw-libview-close" onClick={close}>
        <X aria-hidden />
        <span>{t("cw_files_close")}</span>
      </button>
      <div className="cw-libview-head">
        <BigCover icon={g.cover?.icon ?? ""} titleId={inst ? g.titleId : ""} />
        <div className="cw-libview-text">
          <h2 className="cw-libview-title">{g.title}</h2>
          <span className="cw-libview-tags">
            {platformText(g.platform) ? <span className="cw-tag">{platformText(g.platform)}</span> : null}
            {state ? <span className={`cw-tag${inst ? " is-on" : ""}`}>{inst ? <Check aria-hidden /> : null}{state}</span> : null}
            {upgrade ? (
              <span className="cw-tag cw-libbadge is-update" data-upgrade={upgrade.replace ? "full" : "patch"}>
                {t("cw_lib_badge_update_available", { from: upgrade.from, to: upgrade.to })}
              </span>
            ) : null}
            {g.updates ? <span className="cw-tag">{t("cw_lib_badge_update", { version: newestUpdate(g) })}</span> : null}
            {g.dlc ? <span className="cw-tag">{t("cw_lib_badge_dlc", { n: g.dlc })}</span> : null}
            {g.backports ? <span className="cw-tag">{t("cw_lib_role_backport")}</span> : null}
          </span>
          <dl className="cw-info cw-libview-info">
            {rows.map(([k, v]) => (
              <div key={k}>
                <dt className="cw-dim">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          {g.titleUnread ? (
            <p className="cw-msg cw-dim">{t(g.titleUnread === "img_compressed" ? "cw_lib_unread_compressed" : "cw_lib_unread_other")}</p>
          ) : null}
          {newer ? (
            <p className="cw-msg is-error">{t("cw_lib_fw_newer", { need: g.fw, have: p.firmware ?? "" })}</p>
          ) : null}
          {p.task ? (
            <p className="cw-msg" role="status">
              {p.task.text}
              {p.task.stoppable ? (
                <button type="button" className="cw-focusable cw-button cw-msg-action is-danger" onClick={p.onStop}>
                  <Square aria-hidden />
                  <span>{t("cw_lib_stop")}</span>
                </button>
              ) : null}
            </p>
          ) : null}
          {p.message ? (
            <div className={`cw-msg ${p.message.tone === "error" ? "is-error" : "is-info"}`} role={p.message.tone === "error" ? "alert" : "status"}>
              {p.message.text}
            </div>
          ) : null}
          <InstallHelpStatus />
          <InstallNow queue={p.queue} keys={g.parts.map((x) => x.entry.key)} />
          {refused ? (
            <div className="cw-msg is-error" role="alert" data-install-refused>
              {refused}
            </div>
          ) : null}
          {plan.length || (inst && p.onOpenInstalled) ? (
            <div className="cw-toolbar cw-libview-actions">
              {plan.length && !planQueued ? (
                <button
                  type="button"
                  className="cw-focusable cw-button is-primary"
                  data-action={
                    replacing ? "lib-reinstall-version" : plan.length > 1 ? "lib-install-game-update" : plan[0].role === "update" ? "lib-install-update" : "lib-install-game"
                  }
                  disabled={p.task !== null}
                  onClick={() => ask(replacing && upgrade ? { entries: [plan[0].entry], replace: { from: upgrade.from } } : { entries: plan.map((x) => x.entry) })}
                >
                  <Download aria-hidden />
                  <span>
                    {replacing && upgrade
                      ? t("cw_lib_reinstall_version", { version: upgrade.to })
                      : t(plan.length > 1 ? "cw_lib_install_game_update" : plan[0].role === "update" ? "cw_lib_install_update" : "cw_lib_install")}
                  </span>
                </button>
              ) : null}
              {inst && p.onOpenInstalled ? (
                <button type="button" className="cw-focusable cw-button" data-action="lib-open-installed" onClick={() => p.onOpenInstalled?.(g.titleId)}>
                  <Gamepad2 aria-hidden />
                  <span>{t("cw_lib_open_installed")}</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <h3 className="cw-libview-h3">
        <Layers aria-hidden />
        <span>{t("cw_lib_parts", { n: g.parts.length })}</span>
      </h3>
      {p.onRemoved ? <DuplicatesBox g={g} sizeOf={sizeOf} bound={p.bound ?? null} onRemoved={p.onRemoved} /> : null}
      {allDlc.length > 1 ? (
        <div className="cw-libview-actions">
          <button
            type="button"
            className="cw-focusable cw-button"
            data-action="lib-install-all-dlc"
            disabled={p.task !== null || !addonsRead}
            onClick={() => ask({ entries: allDlc })}
          >
            <Download aria-hidden />
            <span>{t("cw_lib_install_all_dlc", { n: allDlc.length })}</span>
          </button>
        </div>
      ) : null}
      <ul className="cw-libparts">
        {g.parts.map((part, i) => (
          <PartRow key={part.entry.key} g={g} part={part} first={i === 0 && !plan.length} p={p} onCopyPick={setPick} onAskInstall={ask} onCare={onCare} />
        ))}
      </ul>
      {pick ? <DrivePicker e={pick} p={p} onClose={() => setPick(null)} /> : null}
      {care?.kind === "copy-extract" ? (
        <DrivePicker e={care.e} p={p} onClose={() => setCare(null)} onPick={(drive) => p.onCopyExtract?.(care.e, drive)} />
      ) : null}
      {care?.kind === "check" ? <CheckDialog e={care.e} onClose={() => setCare(null)} /> : null}
      {care?.kind === "mount" ? (
        <MountDialog
          e={care.e}
          drives={p.drives}
          onClose={() => setCare(null)}
          onMounted={(at) => {
            setCare(null);
            p.onMountChanged?.(t("cw_mount_done", { path: at }), false);
          }}
        />
      ) : null}
      {confirm ? (
        <InstallConfirm
          ask={confirm}
          onInstall={(entries, replace, rename) => {
            p.onInstall(entries, replace, rename);
            setConfirm(null);
          }}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
    </Modal>
  );
}

/** A drive of this console by its kind, with its folder when there can be several of the kind. */
function driveText(path: string): string {
  if (path === "/data") return t("cw_home_vol_internal");
  const kind = /^\/mnt\/usb\d+$/.test(path) ? t("cw_home_vol_usb") : /^\/mnt\/ext\d+$/.test(path) ? t("cw_home_vol_ext") : "";
  return kind ? `${kind} (${path})` : path;
}

export function placeText(pl: Place): string {
  if (pl.kind === "all") return t("cw_lib_place_all");
  if (pl.kind === "console") return t("cw_lib_this_console");
  if (pl.kind === "drive") return driveText(pl.path);
  return pl.name;
}

/** Which place the Library shows (#1003): a sheet, so ten shares are a list and not a row of buttons. */
export function PlacePicker({ places, current, onPick, onClose }: { places: Place[]; current: string; onPick: (id: string) => void; onClose: () => void }) {
  return (
    <Modal label={t("cw_lib_place_pick")} className="cw-sheet" onBack={onClose}>
      <h2 className="cw-sheet-title">{t("cw_lib_place_pick")}</h2>
      <div className="cw-sheet-items">
        {places.map((pl) => (
          <button
            key={pl.id}
            type="button"
            className={`cw-focusable cw-sheet-item${pl.kind === "drive" ? " cw-libplace-drive" : ""}`}
            aria-pressed={pl.id === current}
            data-place={pl.id}
            data-nav-default={pl.id === current ? "" : undefined}
            onClick={() => {
              onClose();
              onPick(pl.id);
            }}
          >
            {pl.id === current ? <Check aria-hidden /> : pl.kind === "share" ? <Network aria-hidden /> : pl.kind === "all" ? <MapPin aria-hidden /> : <HardDrive aria-hidden />}
            <span className="cw-libplace-name">{placeText(pl)}</span>
          </button>
        ))}
      </div>
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" onClick={onClose}>
          <X aria-hidden />
          <span>{t("cw_dialog_cancel")}</span>
        </button>
      </div>
    </Modal>
  );
}

const PLATFORMS: PlatformFilter[] = ["all", "ps4", "ps5"];

const SHOWS: ShowFilter[] = ["all", "installed", "not_installed", "updates"];

const SHOW_KEYS: Record<ShowFilter, string> = {
  all: "cw_lib_show_all",
  installed: "cw_lib_show_installed",
  not_installed: "cw_lib_show_not_installed",
  updates: "cw_lib_show_updates",
};

/** A card's badge as words (#1073); "" when nothing is known yet. */
export function badgeText(b: Badge): string {
  switch (b.kind) {
    case "installing":
      return b.pct == null ? t("cw_lib_badge_installing") : t("cw_lib_badge_installing_pct", { n: b.pct });
    case "queued":
      return t("cw_lib_badge_queued");
    case "update":
      return t("cw_lib_badge_update_available", { from: b.from, to: b.to });
    case "installed":
      return t("cw_lib_installed");
    case "not_installed":
      return t("cw_lib_show_not_installed");
    default:
      return "";
  }
}

/** The install the PS5 itself does now, with how far it is, its speed and the time left (#1170): the
 *  grid's cards only have room for a percent. Nothing while none runs. */
export function InstallNow({ queue, keys }: { queue: Queue; keys?: readonly string[] }) {
  const item = queue.items.find((i) => i.kind === "install" && i.state === "running" && (!keys || keys.includes(i.key)));
  if (!item) return null;
  const pct = item.bytes_total > 0 ? Math.min(100, Math.floor((item.bytes_done / item.bytes_total) * 100)) : null;
  return (
    <div className="cw-msg is-info" data-install-now={item.id}>
      <span>
        <span dir="auto">{item.name}</span> · {itemLine(queue, item)}
      </span>
      {pct != null && !item.cancel ? (
        <div className="cw-ihelp-progress">
          <div className="cw-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <div className="cw-bar-fill" style={{ width: `${pct}%` }} />
          </div>
          <RateLine id={item.job ? `q:${item.job}` : `q:${item.id}`} done={item.bytes_done} total={item.bytes_total} elapsedS={item.elapsed_s} />
        </div>
      ) : null}
    </div>
  );
}

/** One game of the grid: its cover, name, version and what this console has of it. */
function GameCard({ s, p }: { s: StoreGame; p: LibraryViewProps }) {
  const g = s.group;
  const inst = !!s.installed;
  const size = g ? groupSize(g, p.sizes) : { bytes: 0, partial: false };
  const version = cardVersion(s);
  const meta = [platformText(s.platform), version ? `v${version}` : "", size.bytes > 0 ? formatBytes(size.bytes) : "", g ? (g.formats.map(formatText)[0] ?? "") : ""]
    .filter(Boolean)
    .join(" · ");
  const badge = badgeOf(s, p.queue, p.installed != null, p.installLock ?? null);
  const text = badgeText(badge);
  return (
    <li className="cw-gcard-item">
      <button
        type="button"
        className="cw-focusable cw-gcard cw-libcard"
        data-lib-key={s.key}
        data-badge={badge.kind}
        onClick={() => (g ? p.onOpen(g) : p.onOpenInstalled?.(s.titleId))}
      >
        <CardCover icon={g?.cover?.icon ?? ""} titleId={inst ? s.titleId : ""} />
        {inst ? (
          <span className="cw-libcard-installed" title={t("cw_lib_installed")}>
            <Check aria-hidden />
          </span>
        ) : null}
        <span className="cw-libcard-name">{s.title}</span>
        {g && fileLabel(g.parts, s.title) ? (
          <span className="cw-libcard-file cw-mono cw-dim" title={fileLabel(g.parts, s.title)}>
            {fileLabel(g.parts, s.title)}
          </span>
        ) : null}
        <span className="cw-libcard-meta cw-dim">{meta}</span>
        <span className="cw-gcard-tags">
          {text ? <span className={`cw-tag cw-libbadge is-${badge.kind}`}>{text}</span> : null}
          {g?.titleUnread ? <span className="cw-tag">{t("cw_lib_title_unread")}</span> : null}
          {g?.updates && badge.kind !== "update" ? <span className="cw-tag">{kindText("patch")}</span> : null}
          {g?.dlc ? <span className="cw-tag">{t("cw_lib_badge_dlc", { n: g.dlc })}</span> : null}
          {g?.backports ? (
            <span className="cw-tag">
              <Wrench aria-hidden />
              {t("cw_lib_role_backport")}
            </span>
          ) : null}
          {g && copiesOf(g.parts) > 1 && !g.updates && !g.dlc && !g.backports ? <span className="cw-tag">{t("cw_lib_badge_copies", { n: copiesOf(g.parts) })}</span> : null}
        </span>
      </button>
    </li>
  );
}

/** The Library without state: everything comes in through props (tests render it directly). */
export function LibraryView(p: LibraryViewProps) {
  const [picking, setPicking] = useState(false);
  // Cards drawn so far (#1073): a big library draws PAGE_SIZE at a time, "Show more" adds the next.
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [sheet, setSheet] = useState<"organize" | "trash" | null>(null);
  const entries = useMemo(() => entriesOf(p.sources, p.scans), [p.sources, p.scans]);
  const places = useMemo(() => placesOf(p.sources, entries), [p.sources, entries]);
  // A remembered place that is gone (its share removed, its drive unplugged) shows everything.
  const place = places.find((pl) => pl.id === p.place) ?? places[0];
  const groups = useMemo(() => groupEntries(entriesIn(entries, place.id)), [entries, place.id]);
  // The installed titles join their games; one the library has no copy of is a card of its own.
  const inPlace = useMemo(() => mergeStore(groups, p.installed, place.id), [groups, p.installed, place.id]);
  // The PS4 / PS5 choice is only offered, and only applied, where the place holds both: a
  // remembered "PS4" never empties a place that has none without a button to undo it.
  const mixed = useMemo(() => inPlace.some((s) => s.platform === "ps4") && inPlace.some((s) => s.platform === "ps5"), [inPlace]);
  const platform: PlatformFilter = mixed ? (p.platform ?? "all") : "all";
  const show: ShowFilter = p.installed ? (p.show ?? "all") : "all";
  const all = useMemo(() => filterStorePlatform(inPlace, platform), [inPlace, platform]);
  const shown = useMemo(() => searchStore(filterShow(all, show, p.queue, p.installed != null), p.query), [all, show, p.queue, p.installed, p.query]);
  const open = p.open ? (groups.find((g) => g.key === p.open) ?? null) : null;
  const notes: string[] = [];
  for (const s of p.sources) {
    const scan = p.scans.get(s.id);
    if (scan && !scan.complete) notes.push(t("cw_lib_partial", { name: s.name }));
  }
  const never = p.loaded && p.sources.every((s) => !p.scans.get(s.id)) && !inPlace.length;
  let body;
  if (!p.loaded) body = <p className="cw-dim">{t("cw_games_loading")}</p>;
  else if (never) body = <p className="cw-dim">{t("cw_lib_never")}</p>;
  else if (!shown.length)
    body = <p className="cw-dim">{p.query.trim() ? t("cw_games_no_match", { query: p.query.trim() }) : t("cw_lib_none")}</p>;
  else
    body = (
      <>
        <ul className={`cw-games cw-libgrid${cardSizeClass(p.cards ?? "large")}`} aria-label={t("cw_lib_title")}>
          {shown.slice(0, limit).map((s) => (
            <GameCard key={s.key} s={s} p={p} />
          ))}
        </ul>
        {shown.length > limit ? (
          <button type="button" className="cw-focusable cw-button cw-libmore" data-action="lib-more" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
            <span>{t("cw_lib_show_more", { n: shown.length - limit })}</span>
          </button>
        ) : null}
      </>
    );
  return (
    <div className="cw-games-section">
      <h1 className="cw-h1">
        {t("cw_lib_title")}
        {p.loaded ? <span className="cw-tag">{all.length}</span> : null}
      </h1>
      {p.switcher}
      <div className="cw-toolbar">
        <label className="cw-games-search">
          <Search aria-hidden />
          <input
            className="cw-focusable cw-input"
            type="text"
            value={p.query}
            placeholder={t("cw_games_search")}
            aria-label={t("cw_games_search")}
            autoComplete="off"
            spellCheck={false}
            onChange={(ev) => p.onQuery(ev.target.value)}
          />
        </label>
        {p.task?.stoppable && !open ? (
          <button type="button" className="cw-focusable cw-button" data-action="lib-stop" onClick={p.onStop}>
            <Square aria-hidden />
            <span>{t("cw_lib_stop")}</span>
          </button>
        ) : (
          <button type="button" className="cw-focusable cw-button" data-action="lib-scan" disabled={!!p.task} onClick={p.onScan}>
            <RefreshCw aria-hidden />
            <span>{t("cw_lib_scan")}</span>
          </button>
        )}
        {p.onShares ? (
          <button type="button" className="cw-focusable cw-button" data-action="lib-shares" onClick={p.onShares}>
            <Network aria-hidden />
            <span>{t("cw_files_smb_title")}</span>
          </button>
        ) : null}
        {p.onCareChanged && p.loaded ? (
          <>
            <button type="button" className="cw-focusable cw-button" data-action="lib-organize" disabled={!!p.task} onClick={() => setSheet("organize")}>
              <FolderTree aria-hidden />
              <span>{t("cw_org_open")}</span>
            </button>
            <button type="button" className="cw-focusable cw-button" data-action="lib-trash" onClick={() => setSheet("trash")}>
              <Trash2 aria-hidden />
              <span>{t("cw_care_trash_open")}</span>
            </button>
          </>
        ) : null}
      </div>
      {sheet === "organize" ? (
        <OrganizeSheet entries={entries} bound={p.bound ?? null} onClose={() => setSheet(null)} onChanged={(root) => p.onCareChanged?.(root)} />
      ) : null}
      {sheet === "trash" ? <TrashSheet onClose={() => setSheet(null)} onRestored={() => p.onCareChanged?.("/data")} /> : null}
      {p.loaded && (places.length > 2 || mixed) ? (
        <div className="cw-toolbar cw-libfilter" role="group" aria-label={t("cw_lib_place_pick")}>
          {places.length > 2 ? (
            <button type="button" className="cw-focusable cw-button cw-libfilter-place" data-action="lib-place" aria-pressed={place.id !== ALL_PLACES} onClick={() => setPicking(true)}>
              <MapPin aria-hidden />
              <span>{placeText(place)}</span>
            </button>
          ) : null}
          {mixed
            ? PLATFORMS.map((f) => (
                <button key={f} type="button" className="cw-focusable cw-button" data-action={`lib-platform-${f}`} aria-pressed={platform === f} onClick={() => p.onPlatform?.(f)}>
                  <span>{f === "all" ? t("cw_lib_platform_all") : platformText(f)}</span>
                </button>
              ))
            : null}
        </div>
      ) : null}
      {p.loaded && p.installed ? (
        <div className="cw-toolbar cw-libfilter" role="group" aria-label={t("cw_lib_show_label")}>
          {SHOWS.map((f) => (
            <button
              key={f}
              type="button"
              className="cw-focusable cw-button"
              data-action={`lib-show-${f}`}
              aria-pressed={show === f}
              onClick={() => {
                setLimit(PAGE_SIZE);
                p.onShow?.(f);
              }}
            >
              <span>{t(SHOW_KEYS[f])}</span>
            </button>
          ))}
          {p.onBackportUpdates ? (
            <button
              type="button"
              className="cw-focusable cw-button"
              data-action="lib-backport-updates"
              aria-pressed={!!p.backportUpdates}
              onClick={() => p.onBackportUpdates?.(!p.backportUpdates)}
            >
              <span>{t("cw_lib_backport_updates")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      <p className="cw-dim">{p.sources.length > 1 ? t("cw_lib_sources", { n: p.sources.length - 1 }) : t("cw_lib_no_shares")}</p>
      {p.task && !open ? <p className="cw-dim" role="status">{p.task.text}</p> : null}
      {notes.map((n) => (
        <p key={n} className="cw-dim">
          {n}
        </p>
      ))}
      {p.message && !open ? (
        <div className={`cw-msg ${p.message.tone === "error" ? "is-error" : "is-info"}`} role={p.message.tone === "error" ? "alert" : "status"}>
          {p.message.text}
        </div>
      ) : null}
      {open ? null : <InstallHelpStatus />}
      {open ? null : <InstallNow queue={p.queue} />}
      {body}
      {open ? <Detail g={open} p={p} /> : null}
      {picking && !open ? <PlacePicker places={places} current={place.id} onPick={(id) => p.onPlace?.(id)} onClose={() => setPicking(false)} /> : null}
    </div>
  );
}

/* ---- state ---- */

const consoleSource = (): LibSource => ({ id: CONSOLE_SOURCE, name: t("cw_lib_this_console") });

/**
 * The section's state lives outside the component: a scan, copy or install
 * started here goes on in the helper when the section is left (like an install
 * once the console has it), and the section shows it again, with its outcome,
 * when it opens next. Stop asks the helper to cancel the running job.
 */
interface LibState {
  sources: LibSource[];
  scans: Map<string, LibScan | null>;
  loaded: boolean;
  task: Task | null;
  message: Message | null;
  copied: { key: string; path: string } | null;
  installed: Map<string, InstalledTitle> | null;
  sizes: Map<string, FolderSize>;
}

const lib: LibState = { sources: [], scans: new Map(), loaded: false, task: null, message: null, copied: null, installed: null, sizes: new Map() };
const listeners = new Set<() => void>();
let stopAsked = false;

/** How long a passing note ("Added to the queue: ...") stays; errors stay until replaced (#1017). */
export const INFO_NOTE_MS = 8000;
let infoTimer: ReturnType<typeof setTimeout> | null = null;

function patch(p: Partial<LibState>): void {
  Object.assign(lib, p);
  if (p.message !== undefined) {
    if (infoTimer) clearTimeout(infoTimer);
    infoTimer = null;
    const shown = p.message;
    if (shown && shown.tone === "info")
      infoTimer = setTimeout(() => {
        infoTimer = null;
        if (lib.message === shown) patch({ message: null });
      }, INFO_NOTE_MS);
  }
  for (const fn of Array.from(listeners)) fn();
}

const stopped = () => stopAsked;

/**
 * This console's titles with their names and versions (the grid's badges compare them with the
 * library's updates, #1073). The ids come first, so the cards say "Installed" at once; the
 * versions follow. Never throws.
 */
async function loadInstalledIds(): Promise<void> {
  try {
    const { sources } = await loadSources(call);
    const games = assemble(sources);
    const next = new Map<string, InstalledTitle>();
    for (const g of games) next.set(g.titleId, { version: lib.installed?.get(g.titleId)?.version ?? null, name: g.name });
    patch({ installed: next });
    const info = await loadInfo(
      call,
      games.map((g) => g.titleId),
    );
    if (!info.size) return;
    const withVersions = new Map<string, InstalledTitle>();
    for (const [id, v] of Array.from(next.entries())) withVersions.set(id, { ...v, version: info.get(id)?.version ?? v.version });
    patch({ installed: withVersions });
  } catch {
    // unknown: the cards and the detail say nothing about it
  }
}

/** The saved shares, then each source's cached scan; a cache that cannot be read is said so. */
async function load(): Promise<void> {
  let list: LibSource[] = [consoleSource()];
  try {
    list = list.concat((await listShares()).map((s) => ({ id: s.id, name: s.name })));
  } catch {
    // No shares readable: this console only.
  }
  const next = new Map<string, LibScan | null>();
  const failed: string[] = [];
  for (const s of list) {
    try {
      next.set(s.id, await readScan(s.id));
    } catch (e) {
      next.set(s.id, lib.scans.get(s.id) ?? null);
      failed.push(t("cw_lib_read_failed", { name: s.name, why: failText(e) || (e instanceof ApiError ? e.code : String(e)) }));
    }
  }
  patch({ sources: list, scans: next, loaded: true, ...(failed.length ? { message: { tone: "error", text: failed.join(" · ") } } : {}) });
  void loadInstalledIds();
}

/**
 * Scans `place`'s sources (#1001: the place chosen, not every share), all of them by default;
 * `only` (source ids) narrows it to those (the automatic scan of stale ones, #1073).
 */
async function scanAll(place: string = ALL_PLACES, only?: readonly string[]): Promise<void> {
  if (lib.task) return;
  stopAsked = false;
  // busy before the first await, so a second press cannot start a second run
  patch({ message: null, task: { key: "scan", text: t("cw_lib_scanning", { name: consoleSource().name, n: 0 }), stoppable: true } });
  const failed: string[] = [];
  let list = lib.sources;
  try {
    // the shares as they are now (one may have been added in Files or from the PC since)
    list = [consoleSource(), ...(await listShares()).map((s) => ({ id: s.id, name: s.name }))];
    patch({ sources: list });
  } catch {
    // keep the list we have
  }
  for (const s of sourcesToScan(list, place).filter((x) => !only || only.includes(x.id))) {
    if (stopped()) break;
    patch({ task: { key: "scan", text: t("cw_lib_scanning", { name: s.name, n: 0 }), stoppable: true } });
    try {
      const job = await startScan(s.id);
      const end = await watchSmbJob(job, {
        stopped,
        onStatus: (st: SmbJob) => patch({ task: { key: "scan", text: t("cw_lib_scanning", { name: s.name, n: st.files_total }), stoppable: true } }),
      });
      if (end.end === "failed" || end.end === "gone") failed.push(`${s.name}: ${failText(jobEndError(end))}`);
      const scan = await readScan(s.id);
      // loaded: a scan started before the section's first load (Home's USB card) is that load
      patch({ scans: new Map(lib.scans).set(s.id, scan), loaded: true });
    } catch (e) {
      failed.push(`${s.name}: ${failText(e)}`);
    }
  }
  // a new scan: folder sizes are counted again when asked
  patch({ task: null, loaded: true, sizes: new Map(), ...(failed.length ? { message: { tone: "error", text: t("cw_lib_scan_failed", { list: failed.join(" · ") }) } } : {}) });
  void loadInstalledIds();
}

/** The page's automatic scan ran (once per page load: a failure is not tried again in a loop). */
let autoScanned = false;

/**
 * Games or Home opened (#1073): scan, by itself, each source last scanned a day ago or never (a
 * share; this console's drives only once a share is set up), except a share a running install
 * reads from. Once per page load; the Scan button stays for anything else.
 */
export async function autoScanLibrary(queue: Queue | null): Promise<void> {
  if (autoScanned || lib.task) return;
  autoScanned = true;
  if (!lib.loaded) await load();
  const due = autoScanSources(lib.sources, lib.scans, Math.floor(Date.now() / 1000), queue, CONSOLE_SOURCE);
  if (due.length) await scanAll(ALL_PLACES, due.map((s) => s.id));
}

/** The library as last read, for Home's "Your library" row; loads it once when nothing was read yet. */
export function useLibrarySnapshot(): { sources: LibSource[]; scans: ReadonlyMap<string, LibScan | null>; loaded: boolean } {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    listeners.add(bump);
    if (!lib.loaded && lib.task?.key !== "scan") void load();
    return () => {
      listeners.delete(bump);
    };
  }, []);
  return { sources: lib.sources, scans: lib.scans, loaded: lib.loaded };
}

/**
 * Installs go into the console's queue (#982), in the order given (a game, then its update:
 * the queue runs strictly in order). Each runs when the ones before it are done, with the page
 * open or not. One on a share is installed straight from the share by the helper.
 */
async function install(entries: readonly Entry[], replace = false, rename: ShareRename | null = null): Promise<void> {
  const names: string[] = [];
  try {
    for (const [i, e] of entries.entries()) {
      const name = displayName(e);
      // Name on the PS5 for a package on a share (#1140): it installs with this name
      const named = rename && rename.at === e.at ? { rename: rename.name, ...(rename.all ? { rename_all: true } : {}) } : {};
      await addToQueue({ kind: "install", src: e.at, name, key: e.key, ...(replace ? { replace: true } : {}), ...named, ...(i < entries.length - 1 ? { more: true } : {}) });
      names.push(name);
    }
    patch({ message: { tone: "info", text: t("cw_queue_added", { name: someNames(names) }) } });
  } catch (err) {
    // What went in before the refusal was sent with "more": the page reads it now.
    if (names.length) queueChanged();
    patch({ message: { tone: "error", text: queueAddError(err) } });
  }
}

/** A few names, and how many more there are: a game can have hundreds of add-ons. */
export function someNames(names: readonly string[]): string {
  const more = names.length - 3;
  return more > 1 ? `${names.slice(0, 3).join(", ")}, ${t("cw_cleanup_and_more", { count: more })}` : names.join(", ");
}

/** A copy from a share into `drive`, through the queue as an install is. */
async function copy(e: Entry, drive: string): Promise<void> {
  const name = displayName(e);
  try {
    await addToQueue({ kind: "copy", src: e.at, dest: copyDest(drive, e), name, key: e.key });
    patch({ message: { tone: "info", text: t("cw_queue_added", { name }) } });
  } catch (err) {
    patch({ message: { tone: "error", text: queueAddError(err) } });
  }
}

/** Copies moved to the trash or deleted: left out of the cached scans until the next scan says so. */
function forget(gone: Entry[]): void {
  const next = new Map(lib.scans);
  for (const [id, scan] of lib.scans) {
    if (!scan) continue;
    const drop = new Set(gone.filter((e) => e.source === id).map((e) => e.path));
    if (drop.size) next.set(id, { ...scan, items: scan.items.filter((i) => !drop.has(i.path)) });
  }
  patch({ scans: next, message: { tone: "info", text: t("cw_care_removed", { n: gone.length }) } });
}

/** An archive on a share: copied to `drive`'s homebrew folder and unpacked there (R4), through the queue. */
async function copyExtract(e: Entry, drive: string): Promise<void> {
  const name = displayName(e);
  const folder = archiveFolderName(e.name) || name;
  try {
    await addToQueue({ kind: "extract", src: e.at, dest: `${drive === "/" ? "" : drive}/homebrew/${folder}`, name, key: e.key });
    patch({ message: { tone: "info", text: t("cw_queue_added", { name }) } });
  } catch (err) {
    patch({ message: { tone: "error", text: queueAddError(err) } });
  }
}

function queueAddError(err: unknown): string {
  if (err instanceof ApiError && err.code === "queue_full") return t("cw_queue_full");
  if (err instanceof ApiError && (err.status === 404 || err.code === "not_found")) return t("cw_queue_unsupported");
  return failText(err) || (err instanceof ApiError ? err.code : String(err));
}

async function register(path: string, name: string): Promise<void> {
  if (lib.task) return;
  patch({ task: { key: "register", text: t("cw_lib_registering", { name }), stoppable: false } });
  try {
    await call("/api/apps/register", { path });
    patch({ task: null, message: { tone: "info", text: t("cw_lib_registered", { name }) } });
    void loadInstalledIds();
  } catch (err) {
    patch({ task: null, message: { tone: "error", text: failText(err) || (err instanceof ApiError ? err.code : String(err)) } });
  }
}

const listAny = (path: string, offset: number, limit: number) =>
  call<ListPage>(path.startsWith("smb://") ? "/api/smb/list" : "/api/fs/list", { path, offset, limit });

/**
 * Counts the size of each folder of `g` that the scan left at 0 (a folder's size is not read
 * during a scan: that would walk every game), one after the other with the page's one folder walk.
 * Returns the function that stops it (the detail closed).
 */
function countFolders(g: GameGroup): () => void {
  let cancel: (() => void) | null = null;
  let over = false;
  const todo = g.parts.filter((p) => p.entry.kind === "folder" && p.entry.size <= 0 && !lib.sizes.get(p.entry.key)?.done);
  void (async () => {
    for (const part of todo) {
      if (over) return;
      const key = part.entry.key;
      const w = startFolderSize(part.entry.at, (c) => patch({ sizes: new Map(lib.sizes).set(key, { bytes: c.bytes, done: false }) }), {
        list: listAny,
        now: () => Date.now(),
      });
      if (!w) return; // another walk (Files' Info, Disk usage) holds it: sizes stay unknown
      cancel = w.cancel;
      const r = await w.done;
      cancel = null;
      if (r.end === "done") patch({ sizes: new Map(lib.sizes).set(key, { bytes: r.bytes, done: true }) });
      else {
        const s = new Map(lib.sizes);
        s.delete(key);
        patch({ sizes: s });
      }
    }
  })();
  return () => {
    over = true;
    cancel?.();
  };
}

/** The installed version of `titleId`, read once when its game opens. */
async function loadInstalledVersion(titleId: string): Promise<void> {
  if (!lib.installed?.has(titleId) || lib.installed.get(titleId)?.version) return;
  const info = await loadInfo(call, [titleId]);
  const v = info.get(titleId)?.version ?? null;
  if (v && lib.installed?.has(titleId)) patch({ installed: withInstalledVersion(lib.installed, titleId, v) });
}

/** The installed titles with `titleId`'s version read in, keeping what else is known of it (its
 *  name: a card with no library copy is titled by it). */
export function withInstalledVersion(
  installed: ReadonlyMap<string, InstalledTitle>,
  titleId: string,
  version: string,
): Map<string, InstalledTitle> {
  return new Map(installed).set(titleId, { ...installed.get(titleId), version });
}

/** The Library section: one card per game on the saved shares and this console's drives; its detail installs or copies each part. */
export function Library({
  scan = false,
  ctx,
  switcher,
  cards,
  onOpenInstalled,
}: { scan?: boolean; ctx?: SectionContext; switcher?: ReactNode; cards?: CardSize; onOpenInstalled?: ((titleId: string) => void) | null } = {}) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  // Which place and platform are shown: remembered by this browser (#1003).
  const [view, setView] = useState<LibView>(loadLibView);
  const changeView = useCallback((next: Partial<LibView>) => {
    const merged = { ...viewNow.current, ...next };
    viewNow.current = merged;
    saveLibView(merged);
    setView(merged);
  }, []);
  const [drives, setDrives] = useState<Volume[] | null>(null);
  const [volumes, setVolumes] = useState<Volume[] | null>(null);
  const [bound, setBound] = useState<Bound | null>(null);
  // The open game's installed add-ons (#1096), by title id so another game's never show.
  const [addons, setAddons] = useState<{ titleId: string; labels: Set<string> } | null>(null);
  const openTitle = useRef("");
  const live = useRef(true);
  const root = useRef<HTMLDivElement>(null);
  const stopCount = useRef<(() => void) | null>(null);
  const viewNow = useRef<LibView>(view);
  // Read by the update badges (store.ts upgradeOf) while this render draws them.
  setBackportUpdates(view.backportUpdates);
  // Opened to scan (Home's USB card): that scan is this opening's, no automatic one on top.
  const openedToScan = useRef(scan);

  // Opened to scan (a USB drive just connected): start one, unless one is running already.
  useEffect(() => {
    if (scan && !lib.task) void scanAll();
  }, [scan]);

  useEffect(() => {
    live.current = true;
    listeners.add(bump);
    // A scan running keeps the store current itself; otherwise read the cache again (a share may have been added),
    // then scan what is a day old (#1073), unless this opening is a scan already (Home's USB card).
    if (lib.task?.key !== "scan")
      void load().then(async () => {
        if (openedToScan.current) return;
        const q = await fetchQueue().catch(() => null);
        if (live.current) await autoScanLibrary(q);
      });
    return () => {
      live.current = false;
      listeners.delete(bump);
      stopCount.current?.();
    };
  }, []);

  useEffect(
    () =>
      onNavAction(
        (a) => {
          if (a === "refresh" && lib.task?.key !== "scan") void load();
          return false;
        },
        () => root.current,
      ),
    [],
  );

  const readVolumes = useCallback(() => {
    void call<{ volumes?: unknown }>("/api/volumes").then(
      (r) => {
        if (!live.current) return;
        const all = Array.isArray(r?.volumes) ? (r.volumes as Volume[]) : [];
        setVolumes(all);
        setDrives(all.filter((v) => isDrive(v) && v.writable));
      },
      () => {
        if (!live.current) return;
        setVolumes([]);
        setDrives([]);
      },
    );
  }, []);

  const readAddons = useCallback((titleId: string) => {
    if (!titleId) return;
    void installedAddonLabels(titleId).then((labels) => {
      if (live.current && openTitle.current === titleId) setAddons({ titleId, labels });
    });
  }, []);

  const openGame = useCallback((g: GameGroup | null) => {
    stopCount.current?.();
    stopCount.current = null;
    setOpen(g ? g.key : null);
    openTitle.current = g?.titleId ?? "";
    if (!g) return;
    stopCount.current = countFolders(g);
    if (g.titleId) void loadInstalledVersion(g.titleId);
    if (g.dlc) readAddons(g.titleId);
    // the drives (copy, mount, unpack), every volume (what is mounted) and what the console uses (R3)
    setDrives(null);
    readVolumes();
    void loadBound().then((b) => live.current && setBound(b));
  }, [readVolumes, readAddons]);


  const showInFiles = ctx?.canOpen("files") ? (path: string) => ctx.openSection("files", { path }) : null;
  const { queue, loaded: queueLoaded } = useQueue();
  // The "Installed" tags follow installs that end while the section is open (#1017).
  useTitlesReload(() => {
    void loadInstalledIds();
    readAddons(openTitle.current);
  }, queue, queueLoaded);
  // Another device's install on this console (its install lock), so its game's card says Installing.
  const { jobs } = useJobs();
  const installLock = jobs.find((j) => j.lock)?.name ?? null;

  return (
    <div ref={root}>
      <LibraryView
        switcher={switcher}
        cards={cards}
        onShares={ctx?.canOpen("files") ? () => ctx.openSection("files", { view: "shares" }) : null}
        sources={lib.sources}
        scans={lib.scans}
        loaded={lib.loaded}
        query={query}
        place={view.place}
        platform={view.platform}
        onPlace={(place) => changeView({ place })}
        onPlatform={(platform) => changeView({ platform })}
        task={lib.task}
        message={lib.message}
        open={open}
        drives={drives}
        copied={lib.copied}
        installed={lib.installed}
        firmware={ctx?.status?.firmware ?? null}
        sizes={lib.sizes}
        onQuery={setQuery}
        onScan={() => void scanAll(viewNow.current.place)}
        onStop={() => {
          stopAsked = true;
        }}
        onOpen={openGame}
        onInstall={(e, replace, rename) => void install(e, replace, rename)}
        show={view.show}
        onShow={(show) => changeView({ show })}
        backportUpdates={view.backportUpdates}
        onBackportUpdates={(on) => changeView({ backportUpdates: on })}
        onOpenInstalled={onOpenInstalled ?? null}
        installLock={installLock}
        onCopy={(e, d) => void copy(e, d)}
        onRegister={(path, name) => void register(path, name)}
        queue={queue}
        onCancelQueued={(id) =>
          void cancelQueued(id).catch((err: unknown) =>
            patch({
              message:
                // Stop pressed just as the console's installer took the install (#1017): it goes on.
                err instanceof ApiError && err.code === "install_unstoppable"
                  ? { tone: "info", text: t("cw_queue_install_unstoppable") }
                  : { tone: "error", text: failText(err) || String(err) },
            }),
          )
        }
        onDismissQueued={(id) => void dismissQueued(id).catch((err: unknown) => patch({ message: { tone: "error", text: failText(err) || String(err) } }))}
        addons={addons}
        onShowInFiles={showInFiles}
        bound={bound}
        volumes={volumes}
        onRemoved={(gone) => forget(gone)}
        onCareChanged={(root) => {
          void loadBound().then((b) => live.current && setBound(b));
          void scanAll(root.startsWith("smb://") ? root.slice(6).split("/")[0] : CONSOLE_SOURCE);
        }}
        onOpenSection={ctx ? (id, params) => ctx.openSection(id, params) : null}
        onCopyExtract={(e, drive) => void copyExtract(e, drive)}
        onMountChanged={(text, error) => {
          patch({ message: { tone: error ? "error" : "info", text } });
          readVolumes();
          void loadBound().then((b) => live.current && setBound(b));
        }}
      />
    </div>
  );
}
