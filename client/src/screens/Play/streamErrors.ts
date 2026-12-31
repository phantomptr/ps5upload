// A stream's errors in the user's language. Apart from the Play screen, so the app shell can say a
// stream stopped while another screen shows.

import { connectionBlockedText } from "../../lib/connectionBlocked";
import { isWindows } from "../../lib/platform";
import type { StreamError } from "../../lib/remotePlayStream";
import { isTauriEnv } from "../../lib/tauriEnv";
import type { useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

/** The line for a takeover by the stream's own PS5 user (#1041): only when the engine saw that user
 *  in front on the PS5 right after the end; null otherwise. `userName`: that user's name, when the
 *  pairing has one. */
export function sameUserEndMessage(tr: Tr, e: StreamError, userName?: string | null): string | null {
  if (e.code !== "console_ended" || e.guestPicked || !e.sameUser) return null;
  const user = userName?.trim();
  if (e.sameUser === "picked")
    return user
      ? tr(
          "rp_err_same_user_picked",
          { user },
          `${user} was picked on the PS5, the same user this stream uses, so the PS5 ended it. To play on the PS5 while streaming, stream as a second PS5 user.`,
        )
      : tr(
          "rp_err_same_user_picked_anon",
          undefined,
          "The user this stream uses was picked on the PS5, so the PS5 ended it. To play on the PS5 while streaming, stream as a second PS5 user.",
        );
  return user
    ? tr(
        "rp_err_same_user_in_front",
        { user },
        `The PS5 ended the stream. ${user}, the user this stream uses, is the user in use on the PS5 now: picking ${user} on a controller at the PS5 ends the stream. To play on the PS5 while streaming, stream as a second PS5 user.`,
      )
    : tr(
        "rp_err_same_user_in_front_anon",
        undefined,
        "The PS5 ended the stream. The user this stream uses is the user in use on the PS5 now: picking that user on a controller at the PS5 ends the stream. To play on the PS5 while streaming, stream as a second PS5 user.",
      );
}

/** The plain-English line for an error from the engine or the decoder. `userName`: the name of the
 *  PS5 user the stream played as, when known (the takeover message names it). */
export function streamErrorMessage(tr: Tr, e: StreamError, userName?: string | null): string {
  const blocked = connectionBlockedText(e.detail);
  if (blocked) return blocked;
  switch (e.code) {
    case "busy":
      return tr(
        "rp_err_busy",
        { s: e.retryS ?? 30 },
        `The PS5 is still finishing the last Remote Play session. Try again in ${e.retryS ?? 30} s.`,
      );
    case "held":
      // Our own last session, waited out for minutes and still not let go (#720).
      return tr(
        "rp_err_held",
        undefined,
        "The PS5 still has not let go of the last Remote Play session after several minutes. Press Start to try again. If it keeps refusing, restart the PS5.",
      );
    case "in_use":
      return tr(
        "rp_err_in_use",
        undefined,
        "Another device is using Remote Play on this PS5, or the PS5 is still finishing a session. Close Remote Play on that device, then press Start.",
      );
    case "console_ended":
      // A Play Together friend put this stream's PS5 user on their controller (shown when the
      // stream did not start again by itself).
      if (e.guestPicked)
        return tr(
          "rp_err_guest_took_user",
          { n: e.guestPicked },
          `Player ${e.guestPicked} picked your PS5 user on the TV, so the PS5 ended your stream. Press Start to play again.`,
        );
      // The stream's own user is in use on the PS5 now (#1041).
      if (e.sameUser) return sameUserEndMessage(tr, e, userName) ?? streamErrorMessage(tr, { ...e, sameUser: undefined });
      // Sony's words for a session taken over (#769): a controller at the PS5, another device,
      // or the console turned off. Said plainly instead of as a server error.
      if (/^\s*server shutting down\s*$/i.test(e.detail ?? ""))
        return tr(
          "rp_err_console_took_over",
          undefined,
          "The PS5 ended the stream because something else took it over: a controller at the console was used, another device started Remote Play, or the PS5 was turned off. Press Start to play here again.",
        );
      return tr("rp_err_console_ended", { reason: e.detail }, `The PS5 ended the stream: ${e.detail}`);
    case "no_session":
      return tr("rp_err_no_session", undefined, "The stream ended while this page was away. Press Start to play again.");
    case "asleep":
    case "wake_failed":
      return tr(
        "rp_err_wake",
        undefined,
        "The PS5 is in rest mode and did not wake. Check that it is plugged in and that Settings › System › Power Saving › Features Available in Rest Mode has Stay Connected to the Internet and Enable Turning On PS5 from Network on.",
      );
    case "unreachable": {
      const text = tr(
        "rp_err_unreachable",
        undefined,
        "The PS5 does not answer on the network. Check that it is on, on the same network, and that Remote Play is enabled in its settings.",
      );
      // Until its question is answered, Windows lets no answer of the PS5's search in, while
      // everything else with the PS5 works. In a browser the engine may be on another computer.
      if (!isTauriEnv() || !isWindows()) return text;
      return `${text} ${tr(
        "rp_err_unreachable_windows",
        undefined,
        "If Windows asks whether PS5Upload may use the network, choose Allow: its firewall can be the reason too.",
      )}`;
    }
    case "keys":
      return tr(
        "rp_err_keys2",
        undefined,
        "The PS5 did not accept this app's pairing. Pair again: Play › Set up › Pair.",
      );
    case "pairing_unknown":
      // The PS5 forgot this app's registration: reset, or devices removed on it (#1009).
      return tr(
        "rp_err_pairing_unknown",
        undefined,
        "This PS5 doesn't recognise this pairing any more (for example after a reset or after removing devices on the PS5). Pair again: Play › Set up.",
      );
    case "refused":
      return tr(
        "rp_err_refused",
        undefined,
        "The PS5 refused to start Remote Play. On the console, check Settings › System › Remote Play › Enable Remote Play (turn it off and on again), press Allow in Play › Set up, or pair again. The code below says which refusal it was. Still refused? Restart the PS5: a console on for a long time can refuse until it restarts.",
      );
    case "rp_off":
      return tr(
        "rp_err_rp_off",
        undefined,
        "Remote Play is switched off on the PS5. On the console, open Settings › System › Remote Play and turn on Enable Remote Play (if it already shows on, turn it off and on again), then press Start.",
      );
    case "passcode_cancelled":
      return tr("rp_err_passcode_cancelled", undefined, "Start cancelled: the PS5 needs this user's passcode to start Remote Play.");
    case "passcode_too_many":
      return tr("rp_err_passcode_too_many", undefined, "Too many wrong passcodes; enter it on the PS5.");
    case "passcode_timeout":
      return tr(
        "rp_err_passcode_timeout",
        undefined,
        "The PS5 stopped waiting for the passcode. Press Start and enter it again.",
      );
    case "no_session_id":
      // The console took the session and then never sent its session id (#720: right after a
      // restart, a game another PS5 user started was running).
      return tr(
        "rp_err_no_session_id",
        undefined,
        "The PS5 accepted the stream but did not finish starting it. Look at the TV in case the PS5 is asking something. A game started by another PS5 user can also hold it up: switch to your user or close that game, then press Start.",
      );
    case "video_refused":
      return tr("rp_err_video", undefined, "The PS5 refused that picture size. Try 720p.");
    case "decode":
      return tr("rp_err_decode", undefined, "This device could not decode the picture.");
    case "no_decoder":
      return tr("rp_err_no_decoder", undefined, "This device has no H.264 video decoder, so Remote Play cannot show the picture.");
    case "busy_other":
      return tr(
        "rp_err_busy_other",
        { host: e.host ?? "" },
        `Remote Play is already streaming ${e.host ?? "another console"}. Stop that stream first.`,
      );
    case "lost":
      return tr(
        "rp_err_lost",
        undefined,
        "The connection to the PS5 dropped during the stream. Start it again; if it keeps happening, connect the PS5 or this device by cable.",
      );
    case "socket":
      return tr(
        "rp_err_socket_lost",
        undefined,
        "Lost the connection to the engine and could not get it back within 30 s.",
      );
    default:
      return tr("rp_err_other", undefined, "The stream stopped.");
  }
}

/** The last stream's error, for the Play page of the console at `pageHost`: only the page of the
 *  console that was streamed (`streamedHost`) shows it. With either side unknown it is shown. */
export function streamErrorFor(
  error: StreamError | null,
  streamedHost: string | null,
  pageHost: string | null,
): StreamError | null {
  if (!error) return null;
  return !streamedHost || !pageHost || streamedHost === pageHost ? error : null;
}
