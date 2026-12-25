import { useEffect, useMemo, useState } from "react";
import { File as FileIcon, FileArchive, Folder, HardDrive, ListChecks, Usb } from "lucide-react";

import { useOnChange } from "../../lib/useOnChange";
import { fsExtractList, fsListDir, volumeForPath, type ExtractListing, type Volume } from "../../api/ps5";
import { Button, Checkbox, Input, Modal, SegmentedControl } from "../../components";
import { formatBytes } from "../../lib/format";
import {
  archiveFolderName,
  freeFolderName,
  freeNote,
  freePlanNeeds,
  validFolderName,
  type FreePlan,
} from "../../lib/archiveName";
import { cleanConsolePath, keepBothName } from "../../lib/consolePath";
import { humanizeCaught } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";
import { ConsoleFolderBrowser, DestButton } from "./ConsoleFolderBrowser";

/** What a folder that is already there gets: a new folder beside it, or the files merged in. */
export type ExtractMode = "new" | "merge" | "replace";

export interface ExtractChoice {
  /** The folder the new folder goes in: the archive's own by default, or another one, on any drive. */
  parent: string;
  /** The new folder's name, inside `parent` ("" for Extract here). */
  folder: string;
  merge: boolean;
  replace: boolean;
  password: string;
  /** Extract here (#891): straight into `parent`, no new folder. */
  here?: boolean;
  /** Extract here: top-level entries put under another name (Keep both) or left out (Skip). */
  top?: { from: string; to: string }[];
}

/** Where the archive goes: a new folder (the default), or straight into the folder. */
export type ExtractWhere = "new" | "here";

/** What Extract here does with a top-level entry already in the folder. */
export type HereConflict = "replace" | "keep" | "skip";

/** What to do with the archive: delete it once out (only when everything came out), or delete it
 *  as it is unpacked (`freeArchive`: the console frees each part as it finishes). */
export interface ExtractAfter {
  deleteArchive: boolean;
  freeArchive?: boolean;
}

/** The plan for "Delete the archive as it's unpacked" while it is read: not asked, being read, read
 *  (null: the helper is too old to say), or the reading failed. */
type FreeState = { plan: FreePlan | null } | { loading: true } | { error: string } | null;

/** A drive with less room than the archive itself certainly cannot hold what is in it. Not said
 *  while the archive is deleted as it unpacks on that same drive: its own space comes back then
 *  (the plan says what it needs instead, {@link freeRoomShort}). */
export function extractRoomShort(
  archiveBytes: number,
  freeBytes: number | null | undefined,
  freeing: FreePlan | null = null,
): boolean {
  if (freeing && freeing.mode !== "" && freeing.sameDrive) return false;
  return typeof freeBytes === "number" && archiveBytes > 0 && freeBytes < archiveBytes;
}

/** With the archive deleted as it unpacks: the room the unpack needs at most, when the drive has
 *  less than that; else null. */
export function freeRoomShort(plan: FreePlan | null, freeBytes: number | null | undefined): number | null {
  const need = plan && plan.mode !== "" ? freePlanNeeds(plan) : null;
  return need != null && typeof freeBytes === "number" && freeBytes < need ? need : null;
}

/** "Delete the archive as it's unpacked", and what the console said about doing that here. */
export function FreeWhileExtracting({
  checked,
  onChange,
  state,
  itemsLeftOut,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  state: FreeState;
  /** "Choose items" leaves some out: those would go with the archive, so it is not offered. */
  itemsLeftOut: boolean;
}) {
  const tr = useTr();
  const plan = state && "plan" in state ? state.plan : null;
  const note = plan ? freeNote(plan) : null;
  return (
    <div className="flex flex-col gap-1" data-testid="fs-extract-free">
      <Checkbox
        checked={checked && !itemsLeftOut}
        disabled={itemsLeftOut}
        onChange={onChange}
        label={tr("fs_extract_free", undefined, "Delete the archive as it's unpacked")}
        hint={tr(
          "fs_extract_free_hint",
          undefined,
          "Frees space, but the archive can't be used again. The console reads the whole archive once first, so a damaged one is found before anything is deleted. If it stops part way, you keep everything unpacked so far.",
        )}
      />
      {itemsLeftOut && (
        <p className="text-xs text-[var(--color-text-muted)]" data-testid="fs-extract-free-items">
          {tr("fs_extract_free_items", undefined, "Not with items left out: they would be deleted with the archive.")}
        </p>
      )}
      {checked && !itemsLeftOut && state && "loading" in state && (
        <p className="text-xs text-[var(--color-text-muted)]" data-testid="fs-extract-free-checking">
          {tr("fs_extract_free_checking", undefined, "Checking how this archive can be freed…")}
        </p>
      )}
      {checked && !itemsLeftOut && state && "error" in state && (
        <p role="alert" className="text-xs text-[var(--color-warn,inherit)]" data-testid="fs-extract-free-error">
          {state.error}
        </p>
      )}
      {checked && !itemsLeftOut && state && "plan" in state && !plan && (
        <p role="alert" className="text-xs text-[var(--color-warn,inherit)]" data-testid="fs-extract-free-old">
          {tr("fs_extract_free_old", undefined, "The helper on this PS5 is too old for this. Update the helper.")}
        </p>
      )}
      {checked && !itemsLeftOut && note && (
        <p
          role={note.kind === "refused" ? "alert" : undefined}
          className={`text-xs ${note.kind === "parts" || note.kind === "parts_plain" ? "text-[var(--color-text-muted)]" : "text-[var(--color-warn,inherit)]"}`}
          data-testid="fs-extract-free-note"
          data-kind={note.kind}
        >
          {note.kind === "parts"
            ? tr(
                "fs_extract_free_parts",
                { n: note.parts, size: formatBytes(note.saves) },
                `Frees each of its ${note.parts} parts as soon as everything in it is unpacked: about ${formatBytes(note.saves)} less free space needed.`,
              )
            : note.kind === "parts_plain"
              ? tr(
                  "fs_extract_free_parts_plain",
                  { n: note.parts },
                  `Frees each of its ${note.parts} parts as soon as everything in it is unpacked.`,
                )
              : note.kind === "other_drive"
                ? tr(
                    "fs_extract_free_other_drive",
                    undefined,
                    "The archive is on another drive, so deleting it makes no room on this one. It is still deleted as it unpacks.",
                  )
                : note.kind === "end"
                  ? tr(
                      "fs_extract_free_end",
                      undefined,
                      "This archive can't be freed part by part, so it is deleted once everything is unpacked. Until then it needs room for the archive and what is in it together.",
                    )
                  : tr(
                      "fs_extract_free_refused",
                      undefined,
                      "This archive can't be deleted as it unpacks (it has a second name on the drive, or its folder can't be written). Extract it without this option.",
                    )}
        </p>
      )}
    </div>
  );
}

/** `<parent>/<name>` on the console. */
export function extractPath(parent: string, name: string): string {
  return cleanConsolePath(`${parent}/${name}`);
}

/** The folder an extract writes into. The console writes each file beside its final name, so a
 *  folder on another drive never needs a move between drives. */
export function extractDest(choice: Pick<ExtractChoice, "parent" | "folder" | "here">): string {
  return choice.here ? cleanConsolePath(choice.parent) : extractPath(choice.parent, choice.folder);
}

/** Whether the console takes `dir` as a folder to extract straight into: never a drive's own top
 *  folder (/data, /mnt/usb0), as with any extract (the helper's fsj_path_is_root). */
export function extractHereAllowed(dir: string): boolean {
  const parts = cleanConsolePath(dir).split("/").filter(Boolean);
  return parts[0] === "mnt" ? parts.length >= 3 : parts.length >= 2;
}

/** The archive's top-level entries already in the folder. */
export function hereConflicts(top: string[], exists: (n: string) => boolean): string[] {
  return top.filter((n) => exists(n));
}

/**
 * The job for Extract here: into `parent`, writing into it (merge). With conflicts, `policy`
 * decides: Replace overwrites files of the same name (a folder merges into the one there), Keep
 * both puts each incoming entry under a free name ("a (2).txt"), Skip leaves those entries out.
 * Without a policy (no conflicts) nothing there is ever overwritten.
 */
export function hereChoice(
  parent: string,
  listing: Pick<ExtractListing, "top" | "dirs">,
  conflicts: string[],
  policy: HereConflict | null,
  exists: (n: string) => boolean,
  password: string,
): ExtractChoice {
  const base: ExtractChoice = { parent, folder: "", here: true, merge: true, replace: false, password };
  if (conflicts.length === 0 || !policy) return base;
  if (policy === "replace") return { ...base, replace: true };
  if (policy === "skip") return { ...base, top: conflicts.map((from) => ({ from, to: "" })) };
  const used = new Set<string>(listing.top);
  const top = conflicts.map((from) => {
    const dir = listing.dirs.includes(from);
    let to = from;
    for (let n = 2; n < 10_000 && (exists(to) || used.has(to)); n++) to = keepBothName(from, n, dir);
    used.add(to);
    return { from, to };
  });
  return { ...base, top };
}

/** "Choose items" (#969): the archive's top-level entries left unticked are left out (an empty
 *  `to`), over any rename the choice already had for them. */
export function withSkipped(choice: ExtractChoice, skipped: Iterable<string>): ExtractChoice {
  const out = new Set(skipped);
  if (out.size === 0) return choice;
  const top = (choice.top ?? []).filter((t) => !out.has(t.from));
  for (const from of out) top.push({ from, to: "" });
  return { ...choice, top };
}

/** True when every listed item is unticked and nothing unlisted is left to extract. */
export function nothingChosen(listing: Pick<ExtractListing, "top" | "more">, skipped: ReadonlySet<string>): boolean {
  return !listing.more && listing.top.length > 0 && listing.top.every((n) => skipped.has(n));
}

/** Why a listing failed, as the dialog says it. */
export function listErrorKind(message: string): "password" | "wrong_password" | "old_helper" | "other" {
  if (message.includes("fs_extract_password_required")) return "password";
  if (message.includes("fs_extract_wrong_password")) return "wrong_password";
  if (message.includes("fs_extract_list_unsupported") || message.includes("fs_extract_destination_exists"))
    return "old_helper";
  return "other";
}

/**
 * Which names are already in the chosen location: the listing shown (`exists`) when it is the
 * archive's folder and that listing is known, else the names read from that folder; null while
 * they are being read.
 */
export function namesAt(
  parent: string,
  dir: string,
  exists: ((n: string) => boolean) | undefined,
  names: string[] | null,
): ((n: string) => boolean) | null {
  if (exists && cleanConsolePath(parent) === cleanConsolePath(dir)) return exists;
  if (!names) return null;
  return (n) => names.includes(n);
}

/** The choice the dialog starts a job with: Keep both picks a free name, Merge keeps the one taken. */
export function extractChoice(
  parent: string,
  folder: string,
  mode: ExtractMode,
  exists: (n: string) => boolean,
  password: string,
): ExtractChoice {
  const taken = exists(folder);
  if (!taken || mode === "new")
    return { parent, folder: taken ? freeFolderName(folder, exists) : folder, merge: false, replace: false, password };
  return { parent, folder, merge: true, replace: mode === "replace", password };
}

/**
 * "Choose items" in Extract (#969): the archive's top-level entries, all ticked to start with;
 * an unticked one is left out. The console's extractor names only the top level, so a folder is
 * one item with everything in it.
 */
export function ExtractItemsChoice({
  listing,
  loading,
  error,
  skipped,
  canList,
  onLoad,
  onSkipped,
}: {
  listing: ExtractListing | null;
  loading: boolean;
  error: string | null;
  skipped: ReadonlySet<string>;
  canList: boolean;
  onLoad: () => void;
  onSkipped: (s: Set<string>) => void;
}) {
  const tr = useTr();
  if (!listing) {
    if (!canList) return null;
    return (
      <div className="flex flex-col gap-1" data-testid="fs-extract-choose">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<ListChecks size={14} />}
            onClick={onLoad}
            disabled={loading}
            data-testid="fs-extract-choose-open"
          >
            {loading
              ? tr("fs_extract_here_checking", undefined, "Checking what is in the archive…")
              : tr("fs_extract_choose_open", undefined, "Choose items…")}
          </Button>
          <span className="text-xs text-[var(--color-text-muted)]">
            {tr("fs_extract_choose_hint", undefined, "Everything is extracted unless you choose.")}
          </span>
        </div>
        {error && (
          <p role="alert" className="text-xs text-[var(--color-danger,inherit)]" data-testid="fs-extract-choose-error">
            {error}
          </p>
        )}
      </div>
    );
  }
  const on = listing.top.filter((n) => !skipped.has(n)).length;
  return (
    <div className="flex flex-col gap-2" data-testid="fs-extract-choose">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-[var(--color-text-muted)]">
          {tr("fs_extract_choose_count", { n: on, total: listing.top.length }, "{n} of {total} items chosen")}
        </span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" onClick={() => onSkipped(new Set())} data-testid="fs-extract-choose-all">
          {tr("archive_choose_all", undefined, "Select all")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onSkipped(new Set(listing.top))}
          data-testid="fs-extract-choose-none"
        >
          {tr("archive_choose_none", undefined, "Select none")}
        </Button>
      </div>
      <ul className="max-h-56 overflow-auto rounded-[var(--radius-card)] border border-[var(--glass-edge)] text-xs">
        {listing.top.map((n) => {
          const Icon = listing.dirs.includes(n) ? Folder : FileIcon;
          return (
            <li key={n} className="border-b border-[var(--glass-edge)] px-2.5 py-1 last:border-b-0">
              <Checkbox
                checked={!skipped.has(n)}
                onChange={(v) => {
                  const next = new Set(skipped);
                  if (v) next.delete(n);
                  else next.add(n);
                  onSkipped(next);
                }}
                label={
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon size={14} className="shrink-0 text-[var(--color-muted)]" aria-hidden />
                    <span className="min-w-0 truncate font-mono" title={n}>
                      {n}
                    </span>
                  </span>
                }
              />
            </li>
          );
        })}
      </ul>
      {listing.more && (
        <p className="text-xs text-[var(--color-text-muted)]">
          {tr(
            "fs_extract_choose_more",
            undefined,
            "The archive has more items than could be listed; those not shown are extracted.",
          )}
        </p>
      )}
      {nothingChosen(listing, skipped) && (
        <p role="alert" className="text-xs text-[var(--color-warn,inherit)]">
          {tr("fs_extract_choose_none_left", undefined, "Choose at least one item to extract.")}
        </p>
      )}
    </div>
  );
}

const startMode = (c: ExtractChoice | null): ExtractMode => (c?.replace ? "replace" : c?.merge ? "merge" : "new");

/**
 * Extract an archive on the console: where it goes (next to the archive by
 * default, or any folder on any of the console's drives) and the new folder's
 * name (the archive's, by default), what to do when that folder is already there
 * (Keep both, Merge skipping files already there, Merge replacing them), and a
 * password for an archive that has one. `passwordAsk` reopens it to ask only
 * for the password after the console said it needs one (or that it was wrong).
 */
export function ExtractDialog({
  open,
  name,
  dir,
  exists,
  host = "",
  addr = "",
  volumes = [],
  listNames,
  listTop,
  planFree,
  passwordAsk = null,
  initial = null,
  archiveBytes = 0,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  /** The archive's file name. */
  name: string;
  /** The folder it is in. */
  dir: string;
  /** A name already in `dir` (the listing shown); without it, `dir` is read like any other folder. */
  exists?: (name: string) => boolean;
  /** The console (for its recent folders) and its address (to browse and read another folder). */
  host?: string;
  addr?: string;
  /** The console's writable drives: quick picks for where to extract, and their free space. */
  volumes?: Volume[];
  /** The names in another folder (default: listed on the console; tests pass their own). */
  listNames?: (dir: string) => Promise<string[]>;
  /** The archive's top-level names, for Extract here (default: read on the console; tests pass
   *  their own). */
  listTop?: (parent: string, password: string) => Promise<ExtractListing>;
  /** How the archive would be deleted as it unpacks into `parent` (default: asked of the console;
   *  tests pass their own). Null: the helper is too old to say. */
  planFree?: (parent: string, password: string) => Promise<FreePlan | null>;
  passwordAsk?: "required" | "wrong" | null;
  /** The choice of the run that needs a password: kept as it was. */
  initial?: ExtractChoice | null;
  /** The archive's size. */
  archiveBytes?: number;
  onCancel: () => void;
  onConfirm: (choice: ExtractChoice, after: ExtractAfter) => void;
}) {
  const tr = useTr();
  const [folder, setFolder] = useState(() => initial?.folder || archiveFolderName(name));
  const [mode, setMode] = useState<ExtractMode>(() => startMode(initial));
  const [password, setPassword] = useState("");
  const [deleteArchive, setDeleteArchive] = useState(false);
  // "Delete the archive as it's unpacked": off for every new archive, and what the console said.
  const [freeArchive, setFreeArchive] = useState(false);
  const [freeState, setFreeState] = useState<FreeState>(null);
  const [parent, setParent] = useState(() => initial?.parent ?? dir);
  const [browsing, setBrowsing] = useState(false);
  const [names, setNames] = useState<string[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [where, setWhere] = useState<ExtractWhere>(() => (initial?.here ? "here" : "new"));
  /** Extract here: reading the archive's names, the conflicts found, or why it could not. */
  const [checking, setChecking] = useState(false);
  const [hereAsk, setHereAsk] = useState<{ listing: ExtractListing; conflicts: string[] } | null>(null);
  const [hereError, setHereError] = useState<string | null>(null);
  /** "Choose items" (#969): the archive's top-level entries, and those left unticked. */
  const [items, setItems] = useState<ExtractListing | null>(null);
  const [itemsLoading, setItemsLoading] = useState(false);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());

  // Another archive, or asked again: from the start. Not on the way back to the page, which kept
  // neither the password nor what was chosen.
  const subject = useMemo(() => ({ open, name, initial, dir }), [open, name, initial, dir]);
  useOnChange(subject, () => {
    if (!open) return;
    setItems(null);
    setItemsLoading(false);
    setItemsError(null);
    setSkipped(new Set());
    setParent(initial?.parent ?? dir);
    setBrowsing(false);
    setWhere(initial?.here ? "here" : "new");
    setChecking(false);
    setHereAsk(null);
    setHereError(null);
    setFolder(initial?.folder || archiveFolderName(name));
    setMode(startMode(initial));
    setPassword("");
    if (!initial) {
      setDeleteArchive(false);
      setFreeArchive(false);
      setFreeState(null);
    }
  });

  const asking = passwordAsk != null;
  const elsewhere = cleanConsolePath(parent) !== cleanConsolePath(dir);
  const shown = exists != null;
  // Another folder: read what is in it, so a folder already there still offers Keep both / Merge.
  useEffect(() => {
    if (!open || asking || (!elsewhere && shown)) return;
    let live = true;
    setNames(null);
    setListError(null);
    const read = listNames ?? ((d: string) => fsListDir(addr, d).then((es) => es.map((e) => e.name)));
    read(parent).then(
      (ns) => {
        if (live) setNames(ns);
      },
      (e: unknown) => {
        if (!live) return;
        setNames(null);
        setListError(humanizeCaught(e));
      },
    );
    return () => {
      live = false;
    };
    // listNames is the default reader or a test's: the folder decides when to read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, asking, elsewhere, shown, parent, addr]);

  const existsAt = namesAt(parent, dir, exists, names);
  const here = where === "here";
  const hereOk = extractHereAllowed(parent);
  const okName = here || validFolderName(folder.trim());
  const taken = !here && okName && !asking && !!existsAt && existsAt(folder.trim());
  const blocked =
    !okName ||
    checking ||
    (asking && password === "") ||
    (!asking && (!existsAt || !!listError)) ||
    (!asking && here && !hereOk) ||
    (!asking && !!items && nothingChosen(items, skipped));
  const target = here ? cleanConsolePath(parent) : extractPath(parent, folder.trim());

  // "Choose items": read the archive's top-level names (in its own folder, which is there).
  const loadItems = async () => {
    setItemsLoading(true);
    setItemsError(null);
    const read =
      listTop ?? ((p: string, pw: string) => fsExtractList(addr, extractPath(dir, name), p, { password: pw || undefined }));
    try {
      setItems(await read(dir, password));
      setSkipped(new Set());
    } catch (e) {
      const kind = listErrorKind(e instanceof Error ? e.message : String(e));
      setItemsError(
        kind === "password"
          ? tr("fs_extract_choose_password", undefined, "This archive is password-protected. Enter its password, then choose again.")
          : kind === "wrong_password"
            ? tr("fs_extract_password_wrong", undefined, "That password is wrong. Enter it again.")
            : kind === "old_helper"
              ? tr("fs_extract_choose_old_helper", undefined, "The helper on this PS5 is too old to list the archive. Update the helper to choose items.")
              : tr("fs_extract_here_list_failed", { error: humanizeCaught(e) }, "Couldn't read what is in the archive: {error}"),
      );
    } finally {
      setItemsLoading(false);
    }
  };
  const targetVolume = volumeForPath(volumes, parent);
  const freeBytes = targetVolume ? targetVolume.free_bytes : null;
  const itemsLeftOut = skipped.size > 0;
  const freeing = freeArchive && !itemsLeftOut;
  const freePlan = freeState && "plan" in freeState ? freeState.plan : null;

  // The plan for where it would unpack: asked again when the folder (its drive) changes.
  useEffect(() => {
    if (!open || asking || !freeing) return;
    let live = true;
    setFreeState({ loading: true });
    const read =
      planFree ??
      ((p: string, pw: string) =>
        fsExtractList(addr, extractPath(dir, name), p, { password: pw || undefined, free: true }).then((l) => l.free ?? null));
    read(parent, password).then(
      (plan) => {
        if (live) setFreeState({ plan });
      },
      (e: unknown) => {
        if (!live) return;
        const kind = listErrorKind(e instanceof Error ? e.message : String(e));
        setFreeState({
          error:
            kind === "password" || kind === "wrong_password"
              ? tr("fs_extract_free_password", undefined, "Enter the archive's password to check how it can be freed.")
              : kind === "old_helper"
                ? tr("fs_extract_free_old", undefined, "The helper on this PS5 is too old for this. Update the helper.")
                : tr("fs_extract_here_list_failed", { error: humanizeCaught(e) }, "Couldn't read what is in the archive: {error}"),
        });
      },
    );
    return () => {
      live = false;
    };
    // planFree is the default reader or a test's; the password is read when it is turned on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, asking, freeing, parent, addr, dir, name]);
  const after: ExtractAfter = freeing ? { deleteArchive: false, freeArchive: true } : { deleteArchive };

  const confirm = () => {
    if (blocked) return;
    if (asking && initial) {
      onConfirm({ ...initial, password }, after);
      return;
    }
    if (!existsAt) return;
    if (here) {
      void checkHere(existsAt);
      return;
    }
    onConfirm(withSkipped(extractChoice(parent, folder.trim(), mode, existsAt, password), skipped), after);
  };

  // Extract here: the archive's top-level names against the folder's, asked about once, before
  // anything is written. Nothing there is overwritten unless Replace is picked.
  const checkHere = async (existsNow: (n: string) => boolean) => {
    setChecking(true);
    setHereError(null);
    setHereAsk(null);
    const read =
      listTop ?? ((p: string, pw: string) => fsExtractList(addr, extractPath(dir, name), p, { password: pw || undefined }));
    try {
      const listing = await read(parent, password);
      const conflicts = hereConflicts(listing.top.filter((n) => !skipped.has(n)), existsNow);
      if (conflicts.length === 0) {
        onConfirm(withSkipped(hereChoice(parent, listing, [], null, existsNow, password), skipped), after);
        return;
      }
      setHereAsk({ listing, conflicts });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const kind = listErrorKind(msg);
      setHereError(
        kind === "password"
          ? tr("fs_extract_here_password", undefined, "This archive is password-protected. Enter its password, then Extract.")
          : kind === "wrong_password"
            ? tr("fs_extract_password_wrong", undefined, "That password is wrong. Enter it again.")
            : kind === "old_helper"
              ? tr("fs_extract_here_old_helper", undefined, "The helper on this PS5 is too old for Extract here. Update the helper, or extract into a new folder.")
              : tr("fs_extract_here_list_failed", { error: humanizeCaught(e) }, "Couldn't read what is in the archive: {error}"),
      );
    } finally {
      setChecking(false);
    }
  };

  const settleHere = (policy: HereConflict) => {
    if (!hereAsk || !existsAt) return;
    onConfirm(withSkipped(hereChoice(parent, hereAsk.listing, hereAsk.conflicts, policy, existsAt, password), skipped), after);
  };

  const pick = (p: string) => {
    setParent(p);
    setListError(null);
    setHereAsk(null);
    setHereError(null);
  };

  return (
    <Modal
      open={open}
      onClose={onCancel}
      titleIcon={<FileArchive size={18} />}
      title={tr("fs_extract_title", { name }, `Extract "${name}"`)}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button variant="primary" disabled={blocked} onClick={confirm} data-testid="fs-extract-go">
            {tr("fs_extract_confirm_label", undefined, "Extract")}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          confirm();
        }}
      >
        {asking ? (
          <p role="alert" className="text-[var(--color-warn,inherit)]">
            {passwordAsk === "wrong"
              ? tr("fs_extract_password_wrong", undefined, "That password is wrong. Enter it again.")
              : tr("fs_extract_password_needed", undefined, "This archive is password-protected. Enter its password.")}
          </p>
        ) : (
          <>
            <p className="text-[var(--color-text-muted)]">
              {here
                ? tr(
                    "fs_extract_here_body",
                    undefined,
                    "The console extracts it straight into this folder and keeps the archive. Nothing goes through this computer.",
                  )
                : tr(
                    "fs_extract_body_v2",
                    undefined,
                    "The console extracts it into a new folder and keeps the archive. Nothing goes through this computer.",
                  )}
            </p>
            <SegmentedControl
              ariaLabel={tr("fs_extract_where_label", undefined, "Where the files go")}
              value={where}
              onChange={(v) => {
                setWhere(v as ExtractWhere);
                setHereAsk(null);
                setHereError(null);
              }}
              segments={[
                { value: "new", label: tr("fs_extract_where_new", undefined, "Into a new folder") },
                { value: "here", label: tr("fs_extract_where_here", undefined, "Extract here") },
              ]}
            />
            <div className="flex flex-col gap-2" data-testid="fs-extract-location">
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-xs font-semibold text-[var(--color-muted)]">
                  {tr("fs_extract_location", undefined, "Extract to")}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={parent} data-testid="fs-extract-parent">
                  {parent}
                </span>
                {freeBytes != null && (
                  <span className="shrink-0 text-xs text-[var(--color-muted)]">
                    {formatBytes(freeBytes)} {tr("fs_free", undefined, "free")}
                  </span>
                )}
                {addr && (
                  <Button size="sm" variant="ghost" onClick={() => setBrowsing((b) => !b)} data-testid="fs-extract-change">
                    {browsing
                      ? tr("fs_extract_location_done", undefined, "Done")
                      : tr("fs_extract_location_change", undefined, "Change…")}
                  </Button>
                )}
              </div>
              {elsewhere && (
                <button
                  type="button"
                  className="self-start text-xs text-[var(--color-accent)] hover:underline"
                  onClick={() => pick(dir)}
                  data-testid="fs-extract-beside"
                >
                  {tr("fs_extract_location_beside", undefined, "Back to the archive's folder")}
                </button>
              )}
              {volumes.length > 0 && (
                <div className="grid gap-1 sm:grid-cols-2" data-testid="fs-extract-drives">
                  {volumes.map((v) => {
                    const root = cleanConsolePath(v.path);
                    const Icon = root.startsWith("/mnt/usb") || root.startsWith("/mnt/ext") ? Usb : HardDrive;
                    return (
                      <DestButton key={root} path={root} selected={cleanConsolePath(parent) === root} onPick={pick}>
                        <Icon size={14} className="shrink-0" />
                        <span className="min-w-0 flex-1 truncate font-mono">{root}</span>
                        <span className="shrink-0 text-[var(--color-muted)]">
                          {formatBytes(v.free_bytes)} {tr("fs_free", undefined, "free")}
                        </span>
                      </DestButton>
                    );
                  })}
                </div>
              )}
              {browsing && addr && <ConsoleFolderBrowser open host={host} addr={addr} dest={parent} onDest={pick} />}
              {listError && (
                <p role="alert" className="text-xs text-[var(--color-danger,inherit)]" data-testid="fs-extract-location-error">
                  {tr("fs_move_dest_missing", undefined, "This folder can't be opened. Pick another.")}
                </p>
              )}
              {!existsAt && !listError && (
                <p className="text-xs text-[var(--color-text-muted)]">{tr("loading", undefined, "Loading…")}</p>
              )}
            </div>
            {!here && (
              <Input
                label={tr("fs_extract_folder", undefined, "Folder")}
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                error={okName ? undefined : tr("fs_extract_folder_bad", undefined, "Use one folder name, without “/”.")}
                hint={target}
                autoComplete="off"
                spellCheck={false}
                data-testid="fs-extract-folder"
              />
            )}
            {here && !hereOk && (
              <p role="alert" className="text-xs text-[var(--color-danger,inherit)]" data-testid="fs-extract-here-root">
                {tr(
                  "fs_extract_here_root",
                  undefined,
                  "Files can't be extracted straight into a drive's top folder. Pick a folder on it, or extract into a new folder.",
                )}
              </p>
            )}
            {here && checking && (
              <p className="text-xs text-[var(--color-text-muted)]" data-testid="fs-extract-here-checking">
                {tr("fs_extract_here_checking", undefined, "Checking what is in the archive…")}
              </p>
            )}
            {here && hereError && (
              <p role="alert" className="text-xs text-[var(--color-danger,inherit)]" data-testid="fs-extract-here-error">
                {hereError}
              </p>
            )}
            {here && hereAsk && (
              <div className="flex flex-col gap-2" data-testid="fs-extract-here-conflicts">
                <p>
                  {tr(
                    "fs_extract_here_conflicts",
                    { n: hereAsk.conflicts.length, names: hereAsk.conflicts.slice(0, 3).join(", ") },
                    "{n} of the archive's items are already in this folder ({names}). What should happen to them?",
                  )}
                </p>
                {hereAsk.listing.more && (
                  <p className="text-xs text-[var(--color-text-muted)]">
                    {tr(
                      "fs_extract_here_more",
                      undefined,
                      "The archive has more items than could be checked. Files already here that weren't checked are kept as they are.",
                    )}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  {/* Keep both first and focused: Enter never overwrites unasked. */}
                  <Button size="sm" variant="primary" autoFocus onClick={() => settleHere("keep")} data-testid="fs-extract-here-keep">
                    {tr("fs_extract_here_keep", undefined, "Keep both")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => settleHere("skip")} data-testid="fs-extract-here-skip">
                    {tr("fs_extract_here_skip", undefined, "Skip existing")}
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => settleHere("replace")} data-testid="fs-extract-here-replace">
                    {tr("fs_extract_here_replace", undefined, "Replace")}
                  </Button>
                </div>
                <p className="text-xs text-[var(--color-text-muted)]">
                  {tr(
                    "fs_extract_here_conflicts_hint",
                    undefined,
                    "Keep both gives the incoming items a new name. Skip existing leaves those items out. Replace overwrites files with the same name, and folders are merged; that can't be undone.",
                  )}
                </p>
              </div>
            )}
            {taken && (
              <div className="flex flex-col gap-2" data-testid="fs-extract-exists">
                <p>
                  {elsewhere
                    ? tr("fs_extract_exists_there", { name: folder.trim() }, `A folder named "${folder.trim()}" is already there.`)
                    : tr("fs_extract_exists", { name: folder.trim() }, `A folder named "${folder.trim()}" is already here.`)}
                </p>
                <SegmentedControl
                  ariaLabel={tr("fs_extract_exists_label", undefined, "When the folder is already there")}
                  value={mode}
                  onChange={(v) => setMode(v as ExtractMode)}
                  segments={[
                    { value: "new", label: tr("fs_extract_mode_new", undefined, "Keep both") },
                    { value: "merge", label: tr("fs_extract_mode_merge", undefined, "Merge, skip existing files") },
                    { value: "replace", label: tr("fs_extract_mode_replace", undefined, "Merge, replace files") },
                  ]}
                />
                {mode === "new" && existsAt && (
                  <p className="text-[var(--color-text-muted)]">
                    {tr("fs_extract_new_into", { name: freeFolderName(folder.trim(), existsAt) }, `Extracts into "${freeFolderName(folder.trim(), existsAt)}".`)}
                  </p>
                )}
                {mode === "replace" && (
                  <p role="alert" className="text-[var(--color-danger,inherit)]">
                    {tr(
                      "fs_extract_replace_warn",
                      undefined,
                      "Files in that folder with the same name as one in the archive are overwritten. This can't be undone.",
                    )}
                  </p>
                )}
              </div>
            )}
          </>
        )}
        {!asking && (
          <ExtractItemsChoice
            listing={items}
            loading={itemsLoading}
            error={itemsError}
            skipped={skipped}
            canList={!!addr || !!listTop}
            onLoad={() => void loadItems()}
            onSkipped={(s) => {
              setSkipped(s);
              setHereAsk(null);
            }}
          />
        )}
        {!asking && extractRoomShort(archiveBytes, freeBytes, freeing ? freePlan : null) && (
          <p role="alert" className="text-[var(--color-warn,inherit)]" data-testid="fs-extract-room">
            {tr(
              "fs_extract_room_short_v2",
              { free: formatBytes(freeBytes ?? 0), size: formatBytes(archiveBytes) },
              `This drive has ${formatBytes(freeBytes ?? 0)} free, less than the archive itself (${formatBytes(archiveBytes)}): what is in it will not fit. Extract to another drive, or free some space first.`,
            )}
          </p>
        )}
        {!asking && freeing && freeRoomShort(freePlan, freeBytes) != null && (
          <p role="alert" className="text-[var(--color-warn,inherit)]" data-testid="fs-extract-free-room">
            {tr(
              "fs_extract_free_room",
              { free: formatBytes(freeBytes ?? 0), need: formatBytes(freeRoomShort(freePlan, freeBytes) ?? 0) },
              `This drive has ${formatBytes(freeBytes ?? 0)} free; unpacking it while deleting the archive needs about ${formatBytes(freeRoomShort(freePlan, freeBytes) ?? 0)}.`,
            )}
          </p>
        )}
        {!asking && (
          <FreeWhileExtracting
            checked={freeArchive}
            onChange={setFreeArchive}
            state={freeState}
            itemsLeftOut={itemsLeftOut}
          />
        )}
        {!asking && !freeing && (
          <Checkbox
            checked={deleteArchive}
            onChange={setDeleteArchive}
            label={tr("fs_extract_delete_after", undefined, "Delete the archive after extracting")}
            hint={tr(
              "fs_extract_delete_after_hint",
              undefined,
              "Only when every file came out. A split archive's other parts stay.",
            )}
          />
        )}
        <Input
          type="password"
          label={
            asking
              ? tr("fs_extract_password_label", undefined, "Password")
              : tr("fs_extract_password", undefined, "Password (only if it has one)")
          }
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="off"
          autoFocus={asking}
          data-testid="fs-extract-password"
        />
      </form>
    </Modal>
  );
}
