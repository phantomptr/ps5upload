// In "Restore from a USB backup": save files that are in no backup, on the drive or in a folder
// on this computer, with the game when a folder's name says it. One that names no game is asked
// about, never guessed.
import { useState } from "react";
import { FolderSearch, HardDrive, RotateCcw } from "lucide-react";

import { Button, Select, Spinner } from "../../components";
import type { LooseSave } from "../../api/saveBackup";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";
import { looseFor } from "./looseSaves";

export type LooseWhere = "drive" | "computer";

/** What a search came up with, and where it looked. */
export interface LooseFound {
  where: LooseWhere;
  path: string;
  found: LooseSave[];
  /** Not every folder was looked at. */
  cut: boolean;
}

/** A save picked to be restored, its game known. */
export interface LoosePick {
  file: LooseSave;
  where: LooseWhere;
  titleId: string;
}

/** The found save files, and what to do with each (no state of its own). */
export function LooseList({
  result,
  titleId,
  games,
  gameName,
  chosen,
  onChoose,
  onRestore,
  disabled,
}: {
  result: LooseFound;
  titleId?: string;
  games: { value: string; label: string }[];
  gameName: (titleId: string) => string;
  /** The game said for each folder that names none. */
  chosen: Readonly<Record<string, string>>;
  onChoose: (path: string, titleId: string) => void;
  onRestore: (p: LoosePick) => void;
  disabled?: boolean;
}) {
  const tr = useTr();
  const shown = looseFor(result.found, titleId);
  return (
    <>
      {shown.length === 0 && (
        <p className="text-sm text-[var(--color-muted)]" data-testid="loose-none">
          {tr("saves_loose_none", { path: result.path }, "No PS5 save files (sdimg_…) found in {path}.")}
        </p>
      )}
      {result.cut && (
        <p className="text-xs text-[var(--color-warn)]" data-testid="loose-cut">
          {tr("saves_loose_cut", undefined, "Not every folder was looked at. Put the files in a folder of their own, near the top.")}
        </p>
      )}
      <ul className="flex max-h-[40vh] flex-col gap-1 overflow-y-auto">
        {shown.map((f) => {
          const game = f.title_id ?? chosen[f.path] ?? "";
          return (
            <li
              key={f.path}
              data-testid="loose-save"
              className="flex flex-col gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] px-3 py-2 text-sm"
            >
              <span className="min-w-0">
                <span className="block break-words font-medium">
                  {f.title_id ? gameName(f.title_id) : tr("saves_loose_unknown", undefined, "Game not known")}
                </span>
                <span className="block break-all text-xs text-[var(--color-muted)]">
                  {f.path} · {formatBytes(f.size)}
                </span>
              </span>
              {!f.title_id && (
                <Select
                  label={tr("saves_loose_which", undefined, "Which game are these files from?")}
                  hint={tr("saves_loose_which_hint", undefined, "Not listed? Name the folder after the game's ID (PPSA…) and look again.")}
                  value={game}
                  onChange={(e) => onChoose(f.path, e.target.value)}
                  options={[{ value: "", label: "…" }, ...games]}
                  data-testid="loose-game"
                />
              )}
              <Button
                className="self-end"
                variant="secondary"
                size="sm"
                leftIcon={<RotateCcw size={12} />}
                disabled={disabled || !game}
                onClick={() => onRestore({ file: f, where: result.where, titleId: game })}
                data-testid="loose-restore"
              >
                {tr("saves_usb_restore_to", undefined, "Restore to…")}
              </Button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export default function LooseSaves({
  titleId,
  games,
  gameName,
  find,
  onRestore,
  disabled,
}: {
  titleId?: string;
  games: { value: string; label: string }[];
  gameName: (titleId: string) => string;
  /** Looks for save files; null when the person picked no folder. */
  find: (where: LooseWhere) => Promise<LooseFound | null>;
  onRestore: (p: LoosePick) => void;
  disabled?: boolean;
}) {
  const tr = useTr();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<LooseFound | null>(null);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const look = async (where: LooseWhere) => {
    setBusy(true);
    setError(null);
    try {
      const r = await find(where);
      if (r) setResult(r);
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-2 border-t border-[var(--color-border)] pt-3" data-testid="loose-saves">
      <p className="text-xs text-[var(--color-muted)]">
        {tr("saves_loose_hint", undefined, "Save files (sdimg_…) that aren't in this list, copied by hand for example?")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<HardDrive size={12} />}
          disabled={busy}
          onClick={() => void look("drive")}
          data-testid="loose-drive"
        >
          {tr("saves_loose_drive", undefined, "Look on the drive")}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<FolderSearch size={12} />}
          disabled={busy}
          onClick={() => void look("computer")}
          data-testid="loose-computer"
        >
          {tr("saves_loose_computer", undefined, "Look on this computer…")}
        </Button>
        {busy && <Spinner size={12} tone="inherit" />}
      </div>
      {error && (
        <p className="text-sm text-[var(--color-bad)]" role="alert">
          {error}
        </p>
      )}
      {result && !busy && (
        <LooseList
          result={result}
          titleId={titleId}
          games={games}
          gameName={gameName}
          chosen={chosen}
          onChoose={(path, id) => setChosen((c) => ({ ...c, [path]: id }))}
          onRestore={onRestore}
          disabled={disabled}
        />
      )}
    </div>
  );
}
