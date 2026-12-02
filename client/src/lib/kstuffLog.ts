// A kstuff loaded earlier can stay in the kernel with no process left (seen on FW 13.60: a
// second kstuff sent over it logged "already resident" and exited, and fake packages kept
// working). The process list then shows no kstuff, so the only evidence is kstuff's own lines in
// the console's kernel log. The engine's game doctor reads the same lines
// (engine/crates/ps5upload-engine/src/game_doctor.rs, kstuff_log_evidence).
//
// Only these lines count. The helper's kernel access comes from the loader, not from kstuff, so
// it is never proof on its own; and the log drops old lines, so finding nothing proves nothing.

import { invoke } from "./invokeLogged";

/** What kstuff's own log lines show: its fake-package patch went in, or a later kstuff found
 *  one already in the kernel. `null`: neither line is there. */
export type KstuffLogEvidence = "patched" | "resident" | null;

export function kstuffLogEvidence(log: string | null | undefined): KstuffLogEvidence {
  let found: KstuffLogEvidence = null;
  for (const raw of (log ?? "").split("\n")) {
    const line = raw.toLowerCase();
    if (!line.includes("kstuff")) continue;
    if (line.includes("fpkg patch installed successfully")) return "patched";
    if (line.includes("already resident")) found = "resident";
  }
  return found;
}

/** Reads the console's kernel log (read-only) and looks for kstuff's lines. `null` when the log
 *  can't be read or shows nothing. */
export async function readKstuffLogEvidence(addr: string): Promise<KstuffLogEvidence> {
  try {
    const r = await invoke<{ text?: string }>("ps5_syslog_tail", { addr });
    return kstuffLogEvidence(r?.text);
  } catch {
    return null;
  }
}
