// What went wrong with a place, in the person's language: the engine names it with a code. The
// server's own words stay available under "Details".

import type { RemoteFailure } from "../api/remote";
import type { Translator } from "../state/lang";

/** The app's own words for a failure, or null where only the engine's text says what it was. */
export function remoteErrorText(f: Partial<RemoteFailure>, tr: Translator): string | null {
  switch (f.code) {
    case "auth_failed":
      return tr("rerr_auth", undefined, "The user name or password was not accepted.");
    case "not_reachable":
      return tr("rerr_unreachable", undefined, "No answer from there. Check the address, and that it is turned on.");
    case "signed_out":
    case "not_signed_in":
      return tr("rerr_signed_out", undefined, "You are signed out. Sign in again.");
    case "denied":
      return tr("rerr_denied", undefined, "The sign-in was declined.");
    case "expired":
    case "code_used":
      return tr("rerr_expired", undefined, "The sign-in took too long. Start it again.");
    case "bad_key":
    case "key_missing":
      return tr("rerr_bad_key", undefined, "The key was not accepted. Copy it again from the service's page.");
    case "rate_limited":
    case "quota":
      return tr("rerr_limited", undefined, "The service allows no more requests right now. Try again later.");
    default:
      return null;
  }
}
