// "Keep my set-up on this PS5" is remembered by address, and an address can become another PS5's:
// in a friend's network, or after the old one's key was forgotten from another device. Before anything
// is written there, the PS5 says who it is.

import { askConsoleIdentity } from "../api/ava1";
import { hostOf } from "./addr";
import { useConsoleSetupStore } from "./consoleSetup";

/** The console that said who it is since it came on screen. */
let sure: string | null = null;

/** Another console is on screen, or the same one after a break: ask again. */
export function askWhoAgain(): void {
  sure = null;
}

/** Whether the PS5 at `host` is the one the set-up was switched on (or off) for. False too when it
 *  can't be asked now: nothing is written there until it can. Another PS5 ends the choice. */
export async function isSetupConsole(host: string): Promise<boolean> {
  const h = hostOf(host);
  const known = useConsoleSetupStore.getState().ids[h];
  if (known && sure === h) return true;
  const id = await askConsoleIdentity(h);
  // An engine that can't tell: as before, by the address.
  if (id === "no-route") return !known;
  if (!id) return false;
  const now = id.key;
  if (known && known !== now) {
    useConsoleSetupStore.getState().another(h);
    return false;
  }
  if (!known) useConsoleSetupStore.getState().is(h, now);
  sure = h;
  return true;
}
