import type { CheatMod } from "../../api/ps5";

/** A game's cheat files locked to another game version (#1175), one entry per distinct pair: the
 *  version a file is made for and the game's ("?" when either is unknown). */
export function versionLocks(mods: readonly CheatMod[]): { made: string; have: string }[] {
  const out = new Map<string, { made: string; have: string }>();
  for (const m of mods) {
    if (!m.version_locked) continue;
    const made = m.made_for || "?";
    const have = m.game_version || "?";
    out.set(`${made}\n${have}`, { made, have });
  }
  return [...out.values()];
}

/** The console refuses to switch this cheat on: its file is locked to another game version. A
 *  cheat that is on can still be switched off (only the switch is saved). */
export function lockedOff(m: CheatMod): boolean {
  return !!m.version_locked && !m.on;
}
