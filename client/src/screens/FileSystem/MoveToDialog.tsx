import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { FolderInput, HardDrive, Network, Usb } from "lucide-react";

import type { Volume } from "../../api/ps5";
import { Button, Modal, Spinner } from "../../components";
import { formatBytes } from "../../lib/format";
import { planMove, quickDestinations, volumeOf } from "../../lib/moveTo";
import { spacePlanLink } from "../../lib/spacePlan";
import { namedDriveOf } from "../../lib/driveNames";
import { useTr } from "../../state/lang";
import { ConsoleFolderBrowser, DestButton } from "./ConsoleFolderBrowser";
import { useOnChange } from "../../lib/useOnChange";

export interface MoveItem {
  path: string;
  name: string;
  /** null: not known (a folder nobody measured). */
  size: number | null;
  /** Some of it could not be read: the size is at least this. */
  atLeast?: boolean;
  /** Its size is being measured now. */
  measuring?: boolean;
}

/** Pick where to move the selection, without browsing there first. Says before anything runs
 *  whether it is an instant move on one drive or a copy to another drive, and won't start a
 *  copy that certainly doesn't fit. */
export function MoveToDialog({
  open,
  host,
  addr,
  items,
  volumes,
  startPath,
  onCancel,
  onConfirm,
  servers = [],
  onServer,
  onMeasure,
  onStopMeasuring,
}: {
  open: boolean;
  host: string;
  addr: string;
  items: MoveItem[];
  volumes: Volume[];
  startPath: string;
  onCancel: () => void;
  /** `create`: `dest` isn't there yet and is to be made first. */
  onConfirm: (dest: string, create: boolean) => void;
  /** Measure these folders: another drive was picked, and their size decides whether they fit. */
  onMeasure?: (paths: string[]) => void;
  onStopMeasuring?: () => void;
  /** Saved servers (a NAS share, FTP…), offered as destinations off the PS5 (#953). */
  servers?: { id: string; name: string }[];
  /** A server picked: `move` deletes the originals once the copy there is checked. */
  onServer?: (id: string, move: boolean) => void;
}) {
  const tr = useTr();
  const [dest, setDest] = useState(startPath);
  const [listError, setListError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const quick = useMemo(() => quickDestinations(volumes), [volumes]);

  // Not when the page is only shown again: the folder picked here stays.
  useOnChange(`${open}\n${startPath}`, () => {
    if (open) setDest(startPath);
  });

  const plan = planMove(items, dest, volumes);
  // A drive's homebrew folder that isn't there (a new drive) is made by the move.
  const create = !!listError && missing && quick.some((q) => q.path === dest);
  const unopenable = !!listError && !create;
  const measuring = plan.unknown && items.some((i) => i.measuring);
  // Asked once per dialog, when a copy to another drive first needs a size nobody has.
  const asked = useRef(false);
  useEffect(() => {
    if (!open) asked.current = false;
    if (!open || !plan.unknown || asked.current) return;
    asked.current = true;
    onMeasure?.(items.filter((i) => i.size === null).map((i) => i.path));
  }, [open, plan.unknown, items, onMeasure]);
  // Which drive the destination is on, by the name the user gave it (#1161).
  const destDrive = namedDriveOf(dest, volumes);
  const blocked = plan.fits === "no" || plan.intoItself || plan.alreadyThere || unopenable;
  const what =
    items.length === 1
      ? `"${items[0].name}"`
      : tr("fs_move_n_items", { count: items.length }, `${items.length} items`);

  const summary = plan.intoItself
    ? tr("fs_move_into_itself", undefined, "A folder can't be moved into itself.")
    : plan.alreadyThere
      ? tr("fs_move_already_there", undefined, "Already in this folder.")
      : unopenable
        ? tr("fs_move_dest_missing", undefined, "This folder can't be opened. Pick another.")
        : !plan.crossDrive
          ? tr("fs_move_same_drive", undefined, "Same drive: moves instantly.")
          : plan.fits === "no"
            ? tr(
                "fs_move_no_room",
                { size: formatBytes(plan.bytes) },
                `Another drive, and ${formatBytes(plan.bytes)} won't fit there.`,
              )
            : measuring
              ? tr(
                  "fs_move_cross_measuring",
                  undefined,
                  "Another drive: copies it, checks it, then removes the originals. Measuring the size…",
                )
            : plan.unknown
              ? plan.bytes > 0
                ? tr(
                    "fs_move_cross_at_least",
                    { size: formatBytes(plan.bytes) },
                    "Another drive: copies at least {size}, checks it, then removes the originals. The whole size isn't known, so make sure there is room.",
                  )
                : tr(
                    "fs_move_cross_unknown",
                    undefined,
                    "Another drive: copies it, checks it, then removes the originals. The size isn't known, so make sure there is room.",
                  )
            : tr(
                "fs_move_cross_drive",
                { size: formatBytes(plan.bytes) },
                `Another drive: copies ${formatBytes(plan.bytes)}, checks it, then removes the originals.`,
              );

  return (
    <Modal
      open={open}
      onClose={onCancel}
      size="lg"
      titleIcon={<FolderInput size={18} />}
      title={tr("fs_move_title", { what }, `Move ${what} to…`)}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button variant="primary" disabled={blocked} onClick={() => onConfirm(dest, create)}>
            {tr("fs_move_here", undefined, "Move here")}
          </Button>
        </div>
      }
    >
      <div className="grid gap-3">
        <div>
          <div className="mb-1 text-[11px] font-semibold uppercase text-[var(--color-muted)]">
            {tr("fs_move_drives", undefined, "Drives")}
          </div>
          <div className="grid gap-1 sm:grid-cols-2">
            {quick.map(({ path, volume }) => {
              const external =
                volume.path.startsWith("/mnt/usb") || volume.path.startsWith("/mnt/ext");
              const Icon = external ? Usb : HardDrive;
              return (
                <DestButton key={`q:${path}`} path={path} selected={dest === path} onPick={setDest}>
                  <Icon size={14} className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate" title={volume.drive_name ? `${volume.drive_name} (${path})` : path}>
                    {/* The user's name for the drive (#1161), then where it is mounted now. */}
                    {volume.drive_name && <span className="me-1.5 font-medium">{volume.drive_name}</span>}
                    <span className="font-mono">{path}</span>
                  </span>
                  <span className="shrink-0 text-[var(--color-muted)]">
                    {formatBytes(volume.free_bytes)} {tr("fs_free", undefined, "free")}
                  </span>
                </DestButton>
              );
            })}
          </div>
        </div>

        {onServer && servers.length > 0 && (
          <div data-testid="move-servers">
            <div className="mb-1 text-[11px] font-semibold uppercase text-[var(--color-muted)]">
              {tr("fs_move_servers", undefined, "Saved servers")}
            </div>
            <div className="grid gap-1">
              {servers.map((c) => (
                <div
                  key={c.id}
                  className="flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-1.5 text-xs"
                >
                  <Network size={14} className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  <Button size="sm" variant="ghost" onClick={() => onServer(c.id, false)}>
                    {tr("fs_move_server_copy", undefined, "Copy there…")}
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => onServer(c.id, true)}>
                    {tr("fs_move_server_move", undefined, "Move there…")}
                  </Button>
                </div>
              ))}
            </div>
            <p className="mt-1 text-xs text-[var(--color-muted)]">
              {tr(
                "fs_move_server_hint",
                undefined,
                "A move copies to the server, checks the copy, then removes the originals from the PS5.",
              )}
            </p>
          </div>
        )}

        <ConsoleFolderBrowser
          open={open}
          host={host}
          addr={addr}
          dest={dest}
          onDest={setDest}
          onListError={(e, gone) => {
            setListError(e);
            setMissing(!!gone);
          }}
        />

        <p
          className={`rounded-[var(--radius-field)] border px-3 py-2 text-sm ${
            blocked
              ? "border-[color-mix(in_srgb,var(--color-bad)_40%,transparent)] bg-[var(--color-bad-soft)]"
              : plan.fits === "tight"
                ? "border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-warn-soft)]"
                : "border-[var(--color-border)] bg-[var(--color-surface-2)]"
          }`}
        >
          {destDrive && (
            <span className="font-medium" data-testid="move-dest-drive">
              {tr("fs_move_to_drive", { drive: destDrive }, "To {drive}.")}{" "}
            </span>
          )}
          {summary}
          {create && !blocked && (
            <span data-testid="move-creates-folder">
              {" "}
              {tr("fs_move_will_create", { path: dest }, "{path} isn't there yet and will be created.")}
            </span>
          )}
          {measuring && plan.fits !== "no" && onStopMeasuring && (
            <span className="ms-2 inline-flex items-center gap-2">
              <Spinner size={12} tone="inherit" />
              <button type="button" className="underline" onClick={onStopMeasuring}>
                {tr("fs_move_stop_measuring", undefined, "Stop measuring")}
              </button>
            </span>
          )}
          {plan.fits === "no" && !plan.intoItself && !plan.alreadyThere && !unopenable && (
            <>
              {" "}
              <Link
                to={spacePlanLink({ neededBytes: plan.bytes, drive: volumeOf(dest, volumes)?.path ?? "internal" })}
                className="underline"
              >
                {tr("cleanup_plan_link", undefined, "Plan space")}
              </Link>
            </>
          )}
          {plan.fits === "tight" && !blocked && (
            <>
              {" "}
              {tr(
                "fs_move_tight",
                undefined,
                "It may not fit: the PS5 holds back more space as it writes.",
              )}
            </>
          )}
        </p>
      </div>
    </Modal>
  );
}
