import { useEffect, useState } from "react";
import { Copy, FolderOpen, HardDrive } from "lucide-react";
import { useNavigate } from "react-router";

import { fsPathPresent, type Volume } from "../../api/ps5";
import { Button } from "../../components";
import { transferAddr } from "../../lib/addr";
import { writeClipboard } from "../../lib/clipboard";
import {
  findConsoleInstall,
  findDisplacedInstall,
  type ConsoleInstall,
  type DisplacedInstall,
} from "../../lib/consoleInstall";
import { openInFileSystem } from "../../state/fsNavigation";
import { useTr } from "../../state/lang";
import { useToastStore } from "../../state/toasts";
import { driveWords, folderOf, type GameLocation } from "./whereStored";

export interface ConsoleInstallRead {
  /** The console answered, or could not: nothing more is coming. */
  done: boolean;
  install: ConsoleInstall | null;
  displaced: DisplacedInstall | null;
}

const NOT_READ: ConsoleInstallRead = { done: false, install: null, displaced: null };

/** The game's package on the PS5, and whether an earlier version displaced it (#884). Both look at
 *  the same few files, so each file is asked about once. `stamp`: changes when the game's
 *  installation does. */
export function useConsoleInstall(host: string, titleId: string, stamp: string, enabled: boolean): ConsoleInstallRead {
  const key = `${host}|${titleId}|${stamp}`;
  const [read, setRead] = useState<ConsoleInstallRead & { key: string }>({ ...NOT_READ, key: "" });
  useEffect(() => {
    if (!enabled || !host.trim() || !titleId) return;
    let cancelled = false;
    const asked = new Map<string, Promise<boolean>>();
    const probe = {
      exists: (p: string) => {
        const answer = asked.get(p) ?? fsPathPresent(transferAddr(host), p);
        asked.set(p, answer);
        return answer;
      },
    };
    void (async () => {
      // The console could not say: nothing is claimed.
      const install = await findConsoleInstall(probe, titleId).catch(() => null);
      const displaced = await findDisplacedInstall(probe, titleId).catch(() => null);
      if (!cancelled) setRead({ key, done: true, install, displaced });
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, host, titleId, key]);
  return read.key === key ? read : NOT_READ;
}

/** Copies a path on the PS5, and says whether it worked. */
export function useCopyPath(): (path: string) => Promise<void> {
  const tr = useTr();
  const toast = useToastStore((st) => st.push);
  return async (path) => {
    const ok = await writeClipboard(path);
    toast(
      ok
        ? { message: tr("collection.path_copied", undefined, "Path copied"), tone: "success" }
        : { message: tr("fs_copy_path_failed", undefined, "Couldn't copy the path to the clipboard."), tone: "warn" },
    );
  };
}

/** Where the game is stored on this PS5: each copy's drive and path, to copy or open in Files. */
export function GameLocations({
  places,
  unknown,
  volumes,
}: {
  places: GameLocation[];
  /** The installed game's own place was looked for and not found. */
  unknown: boolean;
  volumes: readonly Volume[];
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const copyPath = useCopyPath();
  if (places.length === 0 && !unknown) return null;

  const kindWord = (p: GameLocation) =>
    p.kind === "package"
      ? tr("cq_opt_pkg", undefined, "Package")
      : p.kind === "image"
        ? tr("installed_badge_image", undefined, "Disk image")
        : tr("installed_badge_folder", undefined, "Folder");
  const copyLabel = tr("collection.copy_path", undefined, "Copy path");
  const filesLabel = tr("game_show_in_files", undefined, "Show in Files");

  return (
    <section className="mb-4" data-testid="game-locations">
      <h3 className="mb-1 text-xs font-medium text-[var(--color-muted)]">
        {tr("cw_games_info_location", undefined, "Location")}
      </h3>
      <ul className="divide-y divide-[var(--color-border)]">
        {places.map((p) => {
          const drive = driveWords(p.path, volumes, tr);
          return (
            <li key={p.path} className="flex items-start gap-2 py-2">
              <HardDrive size={15} className="mt-0.5 shrink-0 text-[var(--color-muted)]" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="text-sm">
                  {drive && <span className="font-medium">{drive}</span>}
                  {drive && " "}
                  <span className="inline-block text-[var(--color-muted)]">
                    {drive && "· "}
                    {kindWord(p)}
                  </span>
                </div>
                <div className="mt-0.5 font-mono text-xs break-all text-[var(--color-muted)] select-text">
                  <bdi dir="ltr">{p.path}</bdi>
                </div>
              </div>
              <div className="flex shrink-0 items-center">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={copyLabel}
                  title={copyLabel}
                  leftIcon={<Copy size={13} />}
                  onClick={() => void copyPath(p.path)}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={filesLabel}
                  title={filesLabel}
                  leftIcon={<FolderOpen size={13} />}
                  onClick={() => openInFileSystem(navigate, folderOf(p))}
                />
              </div>
            </li>
          );
        })}
      </ul>
      {unknown && (
        <p className="py-1 text-xs text-[var(--color-muted)]">
          {tr(
            "game_location_unknown",
            undefined,
            "The app couldn't find out where the installed game is stored.",
          )}
        </p>
      )}
    </section>
  );
}
