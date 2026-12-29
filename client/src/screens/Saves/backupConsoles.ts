// Which PS5 a backup was made on (#1101): the engine knows the PS5s by an id, also when they are
// off, and the app has their names. A backup that says nothing is not guessed at.
import { useEffect, useState } from "react";

import { saveBackupApi, type BackupConsoles } from "../../api/saveBackup";
import { hostOf } from "../../lib/addr";
import type { Translator } from "../../state/lang";
import { useRosterStore } from "../../state/roster";

const NONE: BackupConsoles = { here: null, consoles: [] };

/** A list asks once for all its rows; asked anew after this long. */
const KEEP_MS = 60_000;
const asked = new Map<string, { at: number; answer: Promise<BackupConsoles> }>();

function ask(host: string): Promise<BackupConsoles> {
  const known = asked.get(host);
  if (known && Date.now() - known.at < KEEP_MS) return known.answer;
  // An older engine has no such list: nothing is said about where a backup is from.
  const answer = saveBackupApi.consoles(host).catch(() => {
    asked.delete(host);
    return NONE;
  });
  asked.set(host, { at: Date.now(), answer });
  return answer;
}

export interface MadeOn {
  /** Made on another PS5 than the one looked at. Not when either doesn't say which it is. */
  elsewhere: boolean;
  /** That PS5's name in the app, when it is on the list. */
  name: string | null;
}

/** Where a backup with `id` (its `made_on`) was made, seen from the PS5 at `host`. */
export function madeOn(
  id: string | undefined,
  host: string,
  known: BackupConsoles,
  profiles: readonly { host: string; name: string }[],
): MadeOn {
  if (!id) return { elsewhere: false, name: null };
  const addr = known.consoles.find((c) => c.id === id)?.addr;
  const name = (addr && profiles.find((p) => hostOf(p.host) === hostOf(addr))?.name) || null;
  const elsewhere = known.here ? known.here !== id : !!addr && hostOf(addr) !== hostOf(host);
  return { elsewhere, name };
}

/** `madeOn` for the PS5 at `host`; nothing is known until the engine answered. */
export function useMadeOn(host: string): (b: { made_on?: string }) => MadeOn {
  const [known, setKnown] = useState<BackupConsoles>(NONE);
  const profiles = useRosterStore((s) => s.profiles);
  const addr = hostOf(host);
  useEffect(() => {
    let live = true;
    void ask(addr).then((k) => {
      if (live) setKnown(k);
    });
    return () => {
      live = false;
    };
  }, [addr]);
  return (b) => madeOn(b.made_on, addr, known, profiles);
}

/** "From Living room", or that it's from another PS5 whose name isn't known. */
export function fromConsoleText(m: MadeOn, tr: Translator): string {
  return m.name
    ? tr("save_backup_from_console", { console: m.name }, "From {console}")
    : tr("save_backup_from_other_ps5", undefined, "From another PS5");
}

/** The app's other PS5s than `host`, for a backup to go to. */
export function useOtherConsoles(host: string) {
  const profiles = useRosterStore((s) => s.profiles);
  return profiles.filter((p) => hostOf(p.host) !== hostOf(host));
}
