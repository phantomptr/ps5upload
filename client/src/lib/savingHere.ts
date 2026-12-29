import { formatNumber } from "./formatDate";
import { trStatic } from "./trStatic";

/** What a download does while no bytes move. At its end, this computer makes the files that have
 *  arrived permanent: with many small ones on a slow drive that takes far longer than the last
 *  bytes. At its start (`reading`), the PS5 goes through the whole folder before it sends any. */
export interface SavingHere {
  left: number;
  total: number;
  reading?: true;
}

/** The engine's own words for it, on a job's snapshot and on an operation's status. It sends them
 *  only once it has taken a second. */
export interface SavingFields {
  reading_folder?: boolean | null;
  saving?: boolean | null;
  save_files_left?: number | null;
  save_files_total?: number | null;
}

export function savingHere(snap: SavingFields | null | undefined): SavingHere | undefined {
  if (snap?.reading_folder === true) return { left: 0, total: 0, reading: true };
  if (snap?.saving !== true) return undefined;
  const left = Math.max(0, Number(snap.save_files_left) || 0);
  return { left, total: Math.max(left, Number(snap.save_files_total) || 0) };
}

/** "Saving on this computer… 1,200 of 2,000 files left"; no figures for a single file. */
export function savingHereText({ left, total, reading }: SavingHere): string {
  if (reading) return trStatic("download_reading_folder", "The PS5 is reading the folder…");
  const text = trStatic("download_saving_here", "Saving on this computer…");
  if (total < 2 || left === 0) return text;
  const vars = { left: formatNumber(left), total: formatNumber(total) };
  return `${text} ${trStatic("upload_phase_settling_count", "{left} of {total} files left", vars)}`;
}

/** What an Activity entry keeps of it (the same two figures an upload's last phase has). */
export function savingPhase(saving: SavingHere | undefined) {
  if (saving?.reading) return { phase: "reading" as const };
  return saving
    ? { phase: "saving" as const, filesFinalized: saving.total - saving.left, filesFinalizingTotal: saving.total }
    : { phase: undefined };
}

export function savingOfEntry(e: {
  phase?: string;
  filesFinalized?: number;
  filesFinalizingTotal?: number;
}): SavingHere | undefined {
  if (e.phase === "reading") return { left: 0, total: 0, reading: true };
  if (e.phase !== "saving") return undefined;
  const total = e.filesFinalizingTotal ?? 0;
  return { left: Math.max(0, total - (e.filesFinalized ?? 0)), total };
}
