// Save Data's "Backed up 2 h ago" line.

/** The key of a game and user in the newest-backup map. */
export function backupKey(titleId: string, userId: number): string {
  return `${titleId.toUpperCase()}:${(userId >>> 0).toString(16).padStart(8, "0")}`;
}

/** A backup stamp (`YYYY-MM-DD_HHMMSS`, UTC) as Unix ms; null when it isn't one. */
export function stampMs(stamp: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(stamp);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s);
}

/** How long ago `stamp` was, in the app's language ("2 hours ago", "yesterday"); null when the
 *  stamp can't be read. */
export function backupAgo(stamp: string, now: number, lang: string): string | null {
  const at = stampMs(stamp);
  return at === null ? null : agoText(at, now, lang);
}

/** How long before `now` the moment `at` (both Unix ms) was, in the app's language. */
export function agoText(at: number, now: number, lang: string): string {
  const secs = Math.round((at - now) / 1000);
  let rtf: Intl.RelativeTimeFormat;
  try {
    rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  } catch {
    rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  }
  const abs = Math.abs(secs);
  if (abs < 60) return rtf.format(0, "minute");
  if (abs < 3600) return rtf.format(Math.round(secs / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(secs / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(secs / 86400), "day");
  if (abs < 86400 * 365) return rtf.format(Math.round(secs / (86400 * 30)), "month");
  return rtf.format(Math.round(secs / (86400 * 365)), "year");
}

type Tr = (key: string, vars: Record<string, string> | undefined, fallback: string) => string;

/** What a Back up now still waits for, as the save's row says it (#1039: the backup in the folder
 *  was made, and the button kept spinning while its copy went to the PS5's USB drive). Null when
 *  there is nothing to say: no step known (an older engine), or one this app doesn't know. */
export function nowStepText(
  step: { step: string; drive?: string | null } | undefined,
  tr: Tr,
  driveLabel: (path: string) => string,
): string | null {
  if (!step) return null;
  const drive = step.drive ? driveLabel(step.drive) : "";
  switch (step.step) {
    case "saving":
      return tr("saves_now_saving", undefined, "Backing up from the PS5…");
    case "copying":
      return drive ? tr("saves_now_copying", { drive }, "Copying the backup to the PS5's {drive}…") : null;
    case "checking":
      return drive ? tr("saves_now_checking", { drive }, "Checking the copy on the PS5's {drive}…") : null;
    default:
      return null;
  }
}

/** A network-share check that came after the last backup: when it ran (Unix ms), the consoles
 *  having answered with nothing new to copy (#1187). Null when the last check is that backup's
 *  own, or no console was ever looked at. */
export function shareCheckedNothingNew(
  status: { last_at: number; last_check_at?: number } | null | undefined,
): number | null {
  const at = status?.last_check_at ?? 0;
  return at > 0 && at > (status?.last_at ?? 0) ? at : null;
}

/** A backup-folder round that copied nothing, failed nothing and has no error: "Last check:
 *  {when}, no new changes" rather than "0 backed up, 0 failed" (#1187). */
export function roundFoundNothingNew(
  status: { last_at: number; backed_up: number; failed: number; last_error?: string | null } | null | undefined,
): boolean {
  return !!status && status.last_at > 0 && status.backed_up === 0 && status.failed === 0 && !status.last_error;
}
