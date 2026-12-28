/** Which of the helper's errors about program code on firmware 14 (#1389) `text` is: the cheat was
 *  refused and the setting would allow it, or it was switched off after the setting was and may
 *  still be in the game (payload/include/cheats_plan.h). A helper before the setting words its
 *  refusal differently: that one is null here, since there is no switch to point at. */
export function codeCheatError(text: string | null | undefined): "refused" | "stays" | null {
  if (!text) return null;
  if (/changes the game's program code; on firmware 14 a switch in Cheats allows that/.test(text)) return "refused";
  if (/may stay in the game until it is closed/.test(text)) return "stays";
  return null;
}
