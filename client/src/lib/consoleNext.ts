/**
 * What a console needs next: one reading of its state for every place that says it (Home, the
 * screens behind ConnectionGate, the console's card, the sidebar), so they cannot disagree.
 */

import type { LoaderState } from "../api/ps5";
import type { ProbeStatus } from "../state/connection";
import type { SessionState } from "./consoleSession";
import type { Translator } from "../state/lang";
import { REST_MODE_NETWORK_SETTING_PATH, type HostPower } from "./consolePower";
import { helperTooOldText, showsHelperTooOld } from "./helperTooOld";

export type ConsoleState =
  /** No console added yet. */
  | "none"
  /** This app's own engine does not answer: nothing is known about the console. */
  | "engine"
  | "checking"
  | "rest"
  /** Off, on another network, or at another address. */
  | "away"
  /** A helper runs, but one too old for this app (#877). */
  | "too-old"
  /** The person turned the helper off (#471). */
  | "stopped"
  | "no-helper"
  /** No helper, and nothing on the PS5 that could take one. */
  | "no-loader"
  /** A helper was sent moments ago. */
  | "helper-starting"
  /** The PS5 itself just started; it may be loading its own payloads. */
  | "console-starting"
  /** On, but it seems to wait on its "The PS5 was not turned off properly" screen (#1386). */
  | "power-loss"
  /** The helper runs and has not let this app in yet. */
  | "pairing"
  | "ready";

/** The one thing to press for a state; null when there is nothing this app can do. */
export type ConsoleAction = "add" | "wake" | "find" | "send" | "pair" | null;

export interface ConsoleNextInput {
  host: string;
  engineStatus: ProbeStatus;
  payloadStatus: ProbeStatus;
  power?: HostPower;
  session?: SessionState | null;
  helperTooOld?: boolean;
  /** What the last check knew of the payload loader. */
  loader?: LoaderState | null;
  /** The person turned the helper off. */
  stopped?: boolean;
  /** This console's profile holds a wake credential or session keys. */
  canWake?: boolean;
  /** The helper is sent again by itself once the console is awake. */
  helperReturns?: boolean;
}

export interface ConsoleNext {
  state: ConsoleState;
  /** A word or two, for a badge or a list. */
  label: string;
  title: string;
  /** What to do about it, in a sentence. */
  next: string;
  action: ConsoleAction;
}

export function consoleStateOf(i: ConsoleNextInput): ConsoleState {
  if (!i.host.trim()) return "none";
  if (i.engineStatus === "down") return "engine";
  if (i.session === "needs_pairing") return "pairing";
  if (i.payloadStatus === "up") return "ready";
  if (i.payloadStatus === "unknown") return "checking";
  if (showsHelperTooOld({ payloadStatus: i.payloadStatus, helperTooOld: i.helperTooOld })) return "too-old";
  if (i.power === "rest") return "rest";
  if (i.stopped) return "stopped";
  if (i.power === "unreachable") return "away";
  switch (i.loader) {
    case "down":
      return "no-loader";
    case "helper_starting":
      return "helper-starting";
    case "console_starting":
      return "console-starting";
    case "power_loss_screen":
      return "power-loss";
    default:
      return "no-helper";
  }
}

export function consoleStateLabel(state: ConsoleState, tr: Translator): string {
  switch (state) {
    case "none":
      return tr("v5_home_setup_required", undefined, "Setup required");
    case "engine":
      return tr("console_state_engine", undefined, "App engine not running");
    case "checking":
      // Not answered yet this run (the app just opened, or the check is being confirmed).
      return tr("status_console_checking", undefined, "Checking…");
    case "rest":
      return tr("status_ps5_rest_mode", undefined, "In rest mode");
    case "away":
      return tr("status_ps5_not_answering", undefined, "Not answering");
    case "too-old":
      return tr("console_state_too_old", undefined, "Helper too old");
    case "stopped":
      return tr("cs_card_helper_stopped", undefined, "Helper stopped by you");
    case "helper-starting":
      return tr("console_state_helper_starting", undefined, "Helper starting…");
    case "console-starting":
      return tr("console_state_starting", undefined, "PS5 starting…");
    case "no-helper":
    case "no-loader":
    case "power-loss":
      return tr("cs_card_helper_missing", undefined, "Helper not running");
    case "pairing":
      return tr("status_ps5_needs_pairing", undefined, "Needs pairing");
    case "ready":
      return tr("status_ps5_connected", undefined, "Connected");
  }
}

/** The words for this app's own engine, on Home and in the status bar. */
export function engineStateLabel(status: ProbeStatus, tr: Translator): string {
  switch (status) {
    case "up":
      return tr("engine_state_up", undefined, "Running");
    case "down":
      return tr("engine_state_down", undefined, "Not running");
    default:
      return tr("status_console_checking", undefined, "Checking…");
  }
}

function actionFor(state: ConsoleState, canWake: boolean): ConsoleAction {
  switch (state) {
    case "none":
      return "add";
    case "rest":
      return canWake ? "wake" : null;
    // A sleeping PS5 can look like one that is not answering (lib/wakeState), so Wake comes first
    // here too; looking for it is offered beside it.
    case "away":
      return canWake ? "wake" : "find";
    case "too-old":
    case "stopped":
    case "no-helper":
    case "no-loader": // Payload Manager can still take it, and only a send finds out.
    case "console-starting":
      return "send";
    case "pairing":
      return "pair";
    default:
      return null;
  }
}

/** What to do about a PS5 that waits after a power cut. Seen on one console, so "seems to". */
export function powerLossText(tr: Translator): string {
  return tr(
    "console_next_power_loss",
    undefined,
    "The PS5 is on, but it seems to wait on its “The PS5 was not turned off properly” screen: press the PS button on the controller, continue there, then run the jailbreak again.",
  );
}

export function consoleNext(i: ConsoleNextInput, tr: Translator): ConsoleNext {
  const state = consoleStateOf(i);
  const canWake = !!i.canWake;
  const say = (title: string, next: string): ConsoleNext => ({
    state,
    label: consoleStateLabel(state, tr),
    title,
    next,
    action: actionFor(state, canWake),
  });
  switch (state) {
    case "none":
      return say(
        tr("v5_home_connect_title", undefined, "Connect a PS5 to get started"),
        tr(
          "payload_not_connected_message",
          undefined,
          "Add your console address and send the helper once. We’ll verify capabilities before enabling console actions.",
        ),
      );
    case "engine":
      return say(
        tr("gate_engine_down_title", undefined, "Transfer engine isn't running"),
        tr(
          "gate_engine_down_body_v2",
          undefined,
          "This screen needs the app's engine, which is not answering. The notice at the top of the window says why and can restart it.",
        ),
      );
    case "checking":
      return say(
        tr("gate_checking", undefined, "Checking your PS5…"),
        tr("console_next_checking", undefined, "This takes a few seconds."),
      );
    case "rest":
      return say(
        tr("gate_rest_title", undefined, "Your PS5 is in rest mode"),
        canWake
          ? i.helperReturns
            ? tr(
                "gate_rest_body_auto",
                undefined,
                "Wake it with the controller or Wake below. The helper comes back by itself once it is awake.",
              )
            : tr("gate_rest_body_manual", undefined, "Wake it with the controller or Wake below, then send the helper.")
          : i.helperReturns
            ? tr(
                "gate_rest_body_auto_nowake",
                undefined,
                "Wake it with the controller. The helper comes back by itself once it is awake.",
              )
            : tr("gate_rest_body_manual_nowake", undefined, "Wake it with the controller, then send the helper."),
      );
    case "away":
      return say(
        tr("gate_not_answering_title", undefined, "Your PS5 isn't answering"),
        tr(
          "console_next_away",
          // The console's own menu path, as the wake setup already translates it.
          { path: tr("power_wake_req_restmode_path", undefined, REST_MODE_NETWORK_SETTING_PATH) },
          "It is off, on another network, its address changed, or it is in rest mode with its network features off. To reach it while it rests, turn them on in {path}.",
        ),
      );
    case "too-old": {
      const old = helperTooOldText(tr);
      return say(old.title, old.detail);
    }
    case "stopped":
      return say(
        tr("gate_helper_stopped_title", undefined, "You stopped the helper"),
        tr("console_next_stopped", undefined, "The PS5's files, games and settings need it. Send it again when you want to go on."),
      );
    case "no-helper":
      return say(
        tr("gate_payload_down_title", undefined, "Helper isn't running on the PS5"),
        tr("console_next_no_helper", undefined, "It stops whenever the PS5 restarts or goes into rest mode. Send it again to carry on."),
      );
    case "no-loader":
      return say(
        tr("console_next_no_loader_title_v2", undefined, "This device can't reach a loader on the PS5"),
        tr(
          "console_next_no_loader_v2",
          undefined,
          "Start the standard elfldr on the PS5, for example in Payload Manager, then send the helper. This notices the loader by itself.",
        ),
      );
    case "power-loss":
      return say(tr("gate_payload_down_title", undefined, "Helper isn't running on the PS5"), powerLossText(tr));
    case "helper-starting":
      return say(
        tr("console_next_helper_starting_title", undefined, "The helper is starting"),
        tr("console_next_helper_starting", undefined, "It was sent moments ago. This changes by itself, usually within a minute."),
      );
    case "console-starting":
      return say(
        tr("console_next_starting_title", undefined, "Your PS5 just started"),
        tr(
          "console_next_starting",
          undefined,
          "It may still be loading its own payloads. If the helper is one of them it comes up by itself. If not, send it in a couple of minutes.",
        ),
      );
    case "pairing":
      return say(
        tr("console_next_pairing_title", undefined, "This PS5 hasn't let this device in yet"),
        tr("console_next_pairing", undefined, "Pair with the code the PS5 shows, or press Allow on a device that already uses this PS5."),
      );
    case "ready":
      return say(
        tr("v5_home_console_ready", undefined, "Your PS5 is ready"),
        tr("v5_home_console_ready_desc", undefined, "Helper connected. Console operations are available."),
      );
  }
}
