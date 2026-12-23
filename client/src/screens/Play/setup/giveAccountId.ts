// "Give <user> an ID" on Play › Set up: an account ID for an offline user who has none, without a hex
// number to make up or the way to Accounts and back. The PS5's helper makes it from the user's name
// (as offline activation does), the PS5 is read again, and the ID is kept on this device like one set
// in Accounts. Only ever for a user with no ID: one that has any is changed in Accounts, with what
// that does to their saves.

import { profileActivate, profileInfo, type ProfileInfo } from "../../../api/ps5";
import type { Translator } from "../../../state/lang";
import { formatAccountId } from "../../Accounts/accountId";
import { idChangeOutcome, keepAccountId } from "../../Accounts/accountIdMemory";
import { accountInfoLanguageWarning } from "../../Accounts/accountInfoWarning";

export interface GiveTarget {
  uid: number;
  slot: number;
  username: string;
}

const idOf = (info: ProfileInfo | null, slot: number): string | null => {
  const row = (info?.slots ?? []).find((x) => x.slot === slot);
  return row ? formatAccountId(row.id) : null;
};

/** The signed-in user can be given an ID here: their account was read and holds none. */
export function canGiveId(info: ProfileInfo | null, target: GiveTarget | null): target is GiveTarget {
  return !!target && idOf(info, target.slot) === "—";
}

/** The question before it is written: what it does to saves, and the region-language warning every
 *  account change has (#971). */
export function giveIdMessage(tr: Translator): string {
  return [
    tr(
      "play_setup_give_id_body",
      undefined,
      "PS5Upload makes one from the user's name and writes it to the PS5, which activates the offline account. Saves made from now on are tied to this ID: change it later and they stop being recognised until you set it back.",
    ),
    accountInfoLanguageWarning(tr),
  ].join("\n\n");
}

export type GiveResult =
  | { kind: "given"; id: string }
  /** It has one by now (read just before writing): nothing was written. */
  | { kind: "has_one" }
  | { kind: "user_gone" }
  | { kind: "not_kept"; id: string };

export async function giveAccountId(host: string, addr: string, t: GiveTarget): Promise<GiveResult> {
  // The confirmation may have been open for a while: never over an ID made meanwhile.
  if (!canGiveId(await profileInfo(addr), t)) return { kind: "has_one" };
  const r = await profileActivate(t.slot, null, addr, t.uid);
  const id = formatAccountId(r.id);
  const after = await profileInfo(addr).catch(() => null);
  const outcome = idChangeOutcome(r.id, r.id, { slot: t.slot, uid: t.uid }, after);
  if (outcome.kind === "id_not_kept" || id === "—") return { kind: "not_kept", id };
  // Kept on this device: a restart can drop it, and this step then puts the same one back.
  keepAccountId(host, t.uid, id, t.username);
  return outcome.kind === "user_gone" ? { kind: "user_gone" } : { kind: "given", id };
}
