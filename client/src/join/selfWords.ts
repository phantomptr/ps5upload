// "Play from another device" in words, for the website's pages (PlayPages.tsx) and the app's "Play
// on this device" (screens/Play/PlayFromHere.tsx): the same sentence for the same thing everywhere.

import type { JoinStage } from "../lib/joinClient";
import type { useTr } from "../state/lang";
import { endText } from "./JoinView";
import type { SelfStart, SelfTarget } from "./selfSession";
import type { SelfFind } from "./selfFind";
import { deviceWord } from "./selfCode";

type Tr = ReturnType<typeof useTr>;

/** Why the device is back on the code (or stopped). */
export type Problem =
  | { k: "wrong"; triesLeft: number | null }
  | { k: "expired" }
  | { k: "forgotten" }
  | { k: "busy"; s: number }
  | { k: "old_hub" }
  | { k: "unreachable" }
  | { k: "not_verified" }
  | { k: "off" }
  | { k: "cant_reach"; host: string }
  | { k: "no_hub" }
  | { k: "no_crypto" }
  | { k: "ended"; text: string };

export function problemText(tr: Tr, p: Problem): string {
  switch (p.k) {
    case "wrong":
      return p.triesLeft == null
        ? tr("me_wrong", undefined, "That code didn't work.")
        : p.triesLeft === 1
          ? tr("me_wrong_one", undefined, "That code didn't work. 1 try left.")
          : tr("me_wrong_n", { n: p.triesLeft }, `That code didn't work. ${p.triesLeft} tries left.`);
    case "expired":
      return tr("me_expired", undefined, "This code has expired or was already used. Make a new one at home.");
    case "forgotten":
      return tr("me_forgotten", undefined, "Your PS5 no longer remembers this device. Enter a new code.");
    case "busy":
      return tr("me_busy", { s: p.s }, `Too many tries. Wait ${p.s} seconds, then try again.`);
    case "old_hub":
      return tr("me_hub_old", undefined, "Codes aren't available right now. Try again later.");
    case "unreachable":
      return tr("me_unreachable", undefined, "Couldn't reach the PS5Upload service. Check this screen's internet connection.");
    case "not_verified":
      return tr("me_not_verified", undefined, "Couldn't make sure this is your PS5, so nothing was sent. Enter a new code from home.");
    case "off":
      return tr("me_off", undefined, "Playing from another device is turned off in PS5Upload at home.");
    case "cant_reach":
      return tr("me_home_away", undefined, "Can't reach PS5Upload at home. Is the computer on and PS5Upload running?");
    case "no_hub":
      return tr("me_no_hub", undefined, "This page can't look codes up. Open ps5upload.phantomptr.com/me instead.");
    case "no_crypto":
      return tr("me_no_crypto", undefined, "This browser can't check codes. Try another browser.");
    case "ended":
      return p.text;
  }
}

/** What a code's lookup came to, when it found nothing. */
export function findProblem(r: Exclude<SelfFind, { kind: "found" }>): Problem {
  switch (r.kind) {
    case "wrong":
      return { k: "wrong", triesLeft: r.triesLeft };
    case "busy":
      return { k: "busy", s: r.retryS };
    case "old_hub":
      return { k: "old_hub" };
    case "invalid":
      return { k: "wrong", triesLeft: null };
    default:
      return { k: "unreachable" };
  }
}

/** A refusal or failure before the game started, as what to tell (null: not one). */
export function beforeJoinProblem(tr: Tr, stage: JoinStage, host: string, via: SelfTarget["kind"]): Problem | null {
  if (stage.kind === "refused") {
    switch (stage.why) {
      case "code":
        return { k: "expired" };
      case "device":
        return { k: "forgotten" };
      case "busy":
      case "slow_down":
        return { k: "busy", s: Math.max(1, Math.round(stage.waitS ?? 60)) };
      case "internet_off":
        return { k: "off" };
      case "expired":
        // A trip's place is gone: the code was used, so a new one.
        return via === "trip" ? { k: "expired" } : { k: "ended", text: endText(tr, stage, host, true, false, false, true) };
      default:
        return { k: "ended", text: endText(tr, stage, host, true, false, false, true) };
    }
  }
  if (stage.kind === "ended") {
    if (stage.why === "mismatch") return { k: "not_verified" };
    if (stage.why === "no_room" || stage.why === "no_hub" || stage.why === "gave_up" || stage.why === "lost") return { k: "cant_reach", host };
    return { k: "ended", text: endText(tr, stage, host, true, false, false, true) };
  }
  return null;
}

/** A step of Play being started at home, in a line. */
export function startText(tr: Tr, s: SelfStart): string {
  const name = s.console;
  const other = s.other ?? "PS5";
  switch (s.stage) {
    case "waking":
      return tr("me_start_waking", { console: name }, `Waking ${name}…`);
    case "starting":
      return tr("me_start_starting", { console: name }, `Starting Play on ${name}…`);
    case "passcode":
      return tr("me_pass_title", undefined, "Enter your PS5 passcode");
    case "failed":
      switch (s.why) {
        case "device_playing":
          return tr("me_take_title", { device: other }, `${other} is playing now. Play here instead?`);
        case "not_paired":
          return tr("me_fail_not_paired", { console: name }, `${name} isn't set up for Play yet. Set up Play in PS5Upload at home, then try again.`);
        case "no_answer":
          return tr("me_fail_no_answer", { console: name }, `${name} didn't answer. It must be on or in rest mode, and online at home.`);
        case "rp_off":
          return tr("me_fail_rp_off", { console: name }, `Remote Play is turned off on ${name}. Turn it on in the PS5's settings, under System.`);
        case "in_use":
          return tr("me_fail_in_use", { console: name }, `${name} is already streaming to another PS5Upload or device. Stop it there, then try again.`);
        case "busy":
          return tr("me_fail_busy", { console: name }, `${name} is still finishing its last session. Try again in a moment.`);
        case "other_console":
          return tr("me_fail_other", { other }, `Your other PS5, ${other}, is being played now. Stop it at home first, or play that one.`);
        case "passcode":
          return tr("me_fail_passcode", { console: name }, `${name} needs its sign-in passcode to start Play.`);
        case "timeout":
          return tr("me_fail_timeout", { console: name }, `${name} took too long to start. Try again.`);
        case "slow":
          return tr("me_fail_slow", { s: s.waitS ?? 60 }, `Play was started several times just now. Wait ${s.waitS ?? 60} seconds, then try again.`);
        default:
          return tr("me_fail_failed", { console: name }, `Play couldn't start on ${name}. Try again.`);
      }
  }
}

/** "Remember this car?", by what this device is. */
export function rememberTitle(tr: Tr, word: ReturnType<typeof deviceWord> = deviceWord()): string {
  switch (word) {
    case "car":
      return tr("me_remember_car", undefined, "Remember this car?");
    case "phone":
      return tr("me_remember_phone", undefined, "Remember this phone?");
    case "computer":
      return tr("me_remember_computer", undefined, "Remember this computer?");
    default:
      return tr("me_remember_title", undefined, "Remember this device?");
  }
}
