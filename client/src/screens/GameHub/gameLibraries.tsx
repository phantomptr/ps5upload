import { AlertTriangle } from "lucide-react";

import { fakelibChoiceOf, type FakelibChoice, type FakelibLists } from "../../api/fakelibOff";
import { Button } from "../../components";
import type { ConfirmChoice } from "../../components/ConfirmDialog";
import { useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

/** What the game page shows about a game's own libraries (#1064), or undefined to show nothing:
 *  the switch is there when the game has a fakelib folder (looked at without starting it), when
 *  the helper has seen it start with one, or when the player already picked a setting for it.
 *  `crashed` asks for the suggestion: its last run ended in a crash with its libraries in place,
 *  and they are not off for it now. */
export function gameLibsState(
  lists: FakelibLists,
  titleId: string,
  present: boolean,
): { choice: FakelibChoice; crashed: boolean } | undefined {
  const id = titleId.trim().toUpperCase();
  const choice = fakelibChoiceOf(lists, id);
  if (!present && choice === "default" && !lists.seen.includes(id) && !lists.crashed.includes(id)) return undefined;
  return { choice, crashed: choice !== "off" && lists.crashed.includes(id) };
}

/** The switch's label, which says the setting it is on now. */
export function gameLibsLabel(choice: FakelibChoice, tr: Tr): string {
  if (choice === "off") return tr("game_libs_state_off", undefined, "Game libraries: off for this game");
  if (choice === "on") return tr("game_libs_state_on", undefined, "Game libraries: on for this game");
  return tr("game_libs_state_default", undefined, "Game libraries: used (default)");
}

/** The three settings, as the switch offers them. */
export function gameLibsChoices(tr: Tr): ConfirmChoice[] {
  return [
    {
      value: "default",
      label: tr("game_libs_choice_default", undefined, "Used (default)"),
      detail: tr(
        "game_libs_choice_default_detail",
        undefined,
        "The PS5Upload helper puts the game's own libraries in place when it starts, as it does for every game with them.",
      ),
    },
    {
      value: "off",
      label: tr("game_libs_choice_off", undefined, "Off for this game"),
      detail: tr(
        "game_libs_choice_off_detail",
        undefined,
        "The helper leaves them alone and the game uses the system's libraries. Try this when the game crashes only while the helper runs.",
      ),
    },
    {
      value: "on",
      label: tr("game_libs_choice_on", undefined, "On for this game"),
      detail: tr(
        "game_libs_choice_on_detail",
        undefined,
        "Always used for this game, even when game libraries are turned off in ShadowMount+.",
      ),
    },
  ];
}

/** The suggestion after a crash with the game's libraries in place. Nothing is changed until the
 *  player taps the button. */
export function GameLibsCrashHint({
  busy,
  disabled,
  onTurnOff,
}: {
  busy: boolean;
  disabled: boolean;
  onTurnOff: () => void;
}) {
  const tr = useTr();
  return (
    <div
      className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--color-warn)]"
      data-testid="game-libs-crash-hint"
    >
      <AlertTriangle size={13} className="shrink-0" aria-hidden="true" />
      <span>
        {tr(
          "game_libs_crash_hint",
          undefined,
          "This game crashed last time with its game libraries in place. Try it with them off.",
        )}
      </span>
      <Button
        size="sm"
        variant="secondary"
        loading={busy}
        disabled={disabled}
        onClick={onTurnOff}
        data-testid="game-libs-crash-turn-off"
      >
        {tr("game_libs_turn_off_for_game", undefined, "Turn off for this game")}
      </Button>
    </div>
  );
}
