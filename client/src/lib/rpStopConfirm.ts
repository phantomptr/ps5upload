// Stopping Play ends Play Together for everyone in it: every Stop asks first while friends are in.

import { friendsIn, joinApi } from "../screens/Play/playTogetherState";
import { friendsConfirmed } from "./friendsGuard";

/** Friends in the game on `host` now; 0 when that can't be read (a Stop must still work). */
export async function friendsPlaying(host: string | undefined | null): Promise<number> {
  if (!host) return 0;
  const s = await joinApi.read(host).catch(() => null);
  return s ? friendsIn(s).length : 0;
}

/** The question before a Stop of Play on `host`: `ask(n)` is shown while `n` friends are in its
 *  Play Room (and with `always`, with 0 too: a Stop that asks anyway). A yes with friends in is
 *  noted, so the stop sent next carries `confirm_friends`: without it the engine keeps the
 *  session and stops nothing. True: go ahead and stop. */
export async function askBeforeStop(
  host: string | undefined | null,
  ask: (friends: number) => Promise<boolean>,
  always = false,
): Promise<boolean> {
  // An engine that doesn't answer must not hold the Stop: no friends known after a few seconds.
  const n = await Promise.race([
    friendsPlaying(host),
    new Promise<number>((resolve) => setTimeout(() => resolve(0), 3000)),
  ]);
  if ((n > 0 || always) && !(await ask(n))) return false;
  if (n > 0) friendsConfirmed();
  return true;
}
