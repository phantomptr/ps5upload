import type { ConsoleLight } from "./consolePower";
import { consoleStateLabel, type ConsoleState } from "./consoleNext";
import type { Translator } from "../state/lang";

const STATE: Record<ConsoleLight, ConsoleState> = {
  up: "ready",
  pairing: "pairing",
  rest: "rest",
  unreachable: "away",
  down: "no-helper",
  unknown: "checking",
};

/** The words for one console's status light: the same as everywhere else (lib/consoleNext). */
export function consoleLightLabel(light: ConsoleLight, tr: Translator): string {
  return consoleStateLabel(STATE[light], tr);
}
