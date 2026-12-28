import { formatNumber } from "./formatDate";
import { trStatic } from "./trStatic";

/** A download every byte of which has arrived, while this computer still makes its files permanent:
 *  with many small ones on a slow drive that takes far longer than the last bytes. */
export interface SavingHere {
  left: number;
  total: number;
}

/** The engine's own words for it, on a job's snapshot and on an operation's status. It sends them
 *  only once it has taken a second. */
export interface SavingFields {
  saving?: boolean | null;
  save_files_left?: number | null;
  save_files_total?: number | null;
}

export function savingHere(snap: SavingFields | null | undefined): SavingHere | undefined {
  if (snap?.saving !== true) return undefined;
  const left = Math.max(0, Number(snap.save_files_left) || 0);
  return { left, total: Math.max(left, Number(snap.save_files_total) || 0) };
}

/** "Saving on this computer… 1,200 of 2,000 files left"; no figures for a single file. */
export function savingHereText({ left, total }: SavingHere): string {
  const text = trStatic("download_saving_here", "Saving on this computer…");
  if (total < 2 || left === 0) return text;
  const vars = { left: formatNumber(left), total: formatNumber(total) };
  return `${text} ${trStatic("upload_phase_settling_count", "{left} of {total} files left", vars)}`;
}

/** What an Activity entry keeps of it (the same two figures an upload's last phase has). */
export function savingPhase(saving: SavingHere | undefined) {
  return saving
    ? { phase: "saving" as const, filesFinalized: saving.total - saving.left, filesFinalizingTotal: saving.total }
    : { phase: undefined };
}

export function savingOfEntry(e: {
  phase?: string;
  filesFinalized?: number;
  filesFinalizingTotal?: number;
}): SavingHere | undefined {
  if (e.phase !== "saving") return undefined;
  const total = e.filesFinalizingTotal ?? 0;
  return { left: Math.max(0, total - (e.filesFinalized ?? 0)), total };
}
