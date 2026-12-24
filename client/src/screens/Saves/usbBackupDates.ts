// When each save was last backed up to the PS5's USB drive from this app, so its row can say so.
// The engine's newest-backup list knows only the backup folder and the network share: a row read
// "Not backed up yet" right after "Back up all to USB".
import { hostOf } from "../../lib/addr";
import { NOOP_RELOAD, registerSettingReload } from "../../lib/liveSettings";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";
import { backupKey, stampMs } from "./backupStatus";

const KEY = "ps5upload.saves.usb_backup_dates";
registerSettingReload([KEY], NOOP_RELOAD);

type Dates = Record<string, number>;

const dateKey = (host: string, titleId: string, userId: number) => `${hostOf(host)}|${backupKey(titleId, userId)}`;

export function readUsbDates(raw: string | null = safeGetItem(KEY)): Dates {
  try {
    const v = JSON.parse(raw ?? "null") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === "number"),
    );
  } catch {
    return {};
  }
}

/** Notes a USB backup just made; the dates with it in. */
export function noteUsbBackup(host: string, titleId: string, userId: number, at: number): Dates {
  const next = { ...readUsbDates(), [dateKey(host, titleId, userId)]: at };
  safeSetItem(KEY, JSON.stringify(next));
  return next;
}

/** What a save's row says of its backups: the newest of the folder/share one (`stamp`) and the
 *  USB one. */
export function newestBackup(
  stamp: string | null,
  usbAt: number | undefined,
): { at: number; usb: boolean } | null {
  const at = stamp ? stampMs(stamp) : null;
  if (usbAt !== undefined && (at === null || usbAt > at)) return { at: usbAt, usb: true };
  return at === null ? null : { at, usb: false };
}

export function usbDateOf(dates: Dates, host: string, titleId: string, userId: number): number | undefined {
  return dates[dateKey(host, titleId, userId)];
}
