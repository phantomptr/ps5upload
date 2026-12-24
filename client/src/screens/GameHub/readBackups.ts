// A game's save backups, read from every place they can be: the backup folder, the network share
// and the PS5's own drive. A place that could not be read is told apart from one with no backup:
// "No backups of this save yet" was shown while a share that had some did not answer.
import { saveBackupApi, serverBackupApi, type SaveBackupFile } from "../../api/saveBackup";

/** Which PS5 drive a copy is on. */
export type ConsoleKind = "internal" | "ext" | "usb";

/** A backup in this computer's backup folder, on the network share (#592), or the copy on the
 *  PS5's own internal storage, M.2 (`ext`) or USB drive (`console`). */
export type ListedBackup = SaveBackupFile & { server?: boolean; console?: ConsoleKind };

/** Where a backup is, for its key and for sorting equal stamps: here first, then the server,
 *  then the PS5 drive. */
function placeRank(b: ListedBackup): number {
  return b.server ? 1 : b.console ? 2 : 0;
}

/** Local, server and PS5-drive backups as one list, newest first (a stamp sorts in time order). */
export function mergeBackups(
  local: SaveBackupFile[],
  server: SaveBackupFile[],
  onConsole: SaveBackupFile[] = [],
  consoleKind: ConsoleKind = "ext",
): ListedBackup[] {
  const all: ListedBackup[] = [
    ...local,
    ...server.map((b) => ({ ...b, server: true })),
    ...onConsole.map((b) => ({ ...b, console: consoleKind })),
  ];
  return all.sort((a, b) =>
    a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : placeRank(a) - placeRank(b),
  );
}

/** Where a backup is, as the list's key prefix. */
export function backupPlace(b: ListedBackup): string {
  return b.server ? "server" : b.console ? "console" : "local";
}

/** The places to look in. `drive`: the console (bare IP) whose own drive also has copies. */
export interface BackupPlaces {
  folder: boolean;
  server: boolean;
  drive?: string;
}

export interface BackupsRead {
  backups: ListedBackup[];
  /** The places that could not be read: their backups are not in the list. */
  unread: Array<"folder" | "server" | "drive">;
}

/** The backups of `titleId` that are `mine`, in every one of `places`. Never throws. */
export async function readBackups(
  titleId: string,
  places: BackupPlaces,
  mine: (b: SaveBackupFile) => boolean,
): Promise<BackupsRead> {
  const unread: BackupsRead["unread"] = [];
  const none: SaveBackupFile[] = [];
  const failed = <T,>(place: BackupsRead["unread"][number], instead: T) => () => {
    unread.push(place);
    return instead;
  };
  const [local, server, onConsole] = await Promise.all([
    places.folder ? saveBackupApi.list(titleId).catch(failed("folder", none)) : none,
    places.server ? serverBackupApi.list(titleId).catch(failed("server", none)) : none,
    places.drive
      ? saveBackupApi.consoleList(places.drive, titleId).catch(failed("drive", { kind: "", backups: none }))
      : { kind: "", backups: none },
  ]);
  return {
    backups: mergeBackups(
      local.filter(mine),
      server.filter(mine),
      onConsole.backups.filter(mine),
      onConsole.kind === "usb" || onConsole.kind === "internal" ? onConsole.kind : "ext",
    ),
    unread,
  };
}
