import type { Translator } from "../../state/lang";

/** Why a backport waits: the person added a system library to this game themselves. */
export const addedByHandText = (tr: Translator): string =>
  tr(
    "own_libs_before_backport",
    undefined,
    "You added a system library to this game. Remove it on the game's page first.",
  );
