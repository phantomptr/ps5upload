// Pair this app with a console (Remote Play registration, run on the console by the helper):
// the wake credential and both session keys come back from one call and are kept with the
// console's saved profile. Connection's Wake & sign in and Play's setup checklist both use it.

import { RemotePlayOffError, pairForWake } from "../api/ps5";
import { audit } from "../state/auditLog";
import { useRosterStore, withConsolePrefix } from "../state/roster";
import { mgmtAddr } from "./addr";
import { isValidSessionKey } from "./wakeState";

/** The user said no to turning Remote Play on: nothing was changed and nothing failed. */
export class PairingDeclinedError extends Error {
  constructor() {
    super("Remote Play stays off on the PS5");
    this.name = "PairingDeclinedError";
  }
}

/** Asks the user whether to switch Remote Play on (`off` says what is off). True = go ahead. */
export type AskTurnOnRemotePlay = (off: RemotePlayOffError) => Promise<boolean>;

/** The helper's pairing; when Remote Play is off on the PS5, the user is asked first and, on a yes,
 *  it pairs again with the setting switched on. Without `ask` the RemotePlayOffError is thrown. */
export async function pairAskingFirst(
  pair: (turnOn: boolean) => Promise<PairResultLike>,
  ask?: AskTurnOnRemotePlay,
): Promise<PairResultLike> {
  try {
    return await pair(false);
  } catch (e) {
    if (!(e instanceof RemotePlayOffError) || !ask) throw e;
    if (!(await ask(e))) throw new PairingDeclinedError();
    return pair(true);
  }
}
type PairResultLike = Awaited<ReturnType<typeof pairForWake>>;

/** Pair and keep the keys. Returns the console's nickname when it said one. Throws the engine's
 *  own error (already specific: "no signed-in user with an activated PSN account…"). */
export async function pairConsole(
  host: string,
  profileId: string,
  addr = mgmtAddr(host),
  /** The PIN the PS5 shows under Link Device, and the account to pair (no helper needed). */
  manual?: { pin: string; accountIdB64: string; userName?: string },
  /** The helper's pairing found Remote Play off: ask the user before it is switched on. */
  askTurnOn?: AskTurnOnRemotePlay,
): Promise<string | null> {
  const r = manual
    ? await pairForWake(host, addr, manual)
    : await pairAskingFirst((turnOn) => pairForWake(host, addr, undefined, turnOn), askTurnOn);
  const st = useRosterStore.getState();
  // Both keys arrive from the same handshake, already padded to the 16-byte form the session
  // code parses. A pairing is one PS5 user's: it joins the console's paired users (another
  // user's pairing stays) and becomes the one Start and Wake use.
  if (isValidSessionKey(r.regist_key) && isValidSessionKey(r.rp_key)) {
    st.addRpPairing(profileId, {
      account_id: r.account_id_b64 ?? "",
      name: r.user_name || manual?.userName || "",
      wake_credential: r.credential,
      wake_regist_key: r.regist_key,
      wake_rp_key: r.rp_key,
    });
  } else {
    st.setWakeCredential(profileId, r.credential);
  }
  audit("system_wake", withConsolePrefix(host, manual ? "paired with the PS5's PIN" : "paired for wake"));
  return r.nickname || null;
}
