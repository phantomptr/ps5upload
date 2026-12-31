/**
 * The operating system refused to open a connection to the PS5 (#1450): nothing left this computer,
 * so nothing about the PS5 (its loader, its helper, rest mode) is the reason. Most often it is a VPN
 * that keeps the home network out, or a firewall.
 *
 * Windows says WSAEACCES (10013), macOS and Linux EPERM (1) or EACCES (13). The last two are a
 * file's errors as well, and Windows gives 10013 for a port of its own it may not open, so the
 * number counts only right behind the words of a connection attempt. The words of the system itself
 * are in its language; the number is not.
 */
import { isMobile } from "./platform";
import { isTauriEnv } from "./tauriEnv";
import { trStatic } from "./trStatic";

const ATTEMPT =
  /(?:\bconnect(?:ing)? (?:to )?\S+|\bconnecting for [a-z ]+|\bnetwork): [^\n]{0,300}?\(os error (?:1|13|10013)\)/i;

export function connectionBlockedHere(raw: string | null | undefined): boolean {
  // In the phone apps the same number is a missing permission, which has words of its own.
  return !!raw && ATTEMPT.test(raw) && !(isTauriEnv() && isMobile());
}

/** The `error_reason` a failed job gets for it (api/ps5 `jobStatus`). */
export const BLOCKED_HERE = "connection_blocked_here";

export function blockedHereText(): string {
  return trStatic(
    "err_connection_blocked_here",
    "This computer blocked the connection to the PS5. Most often a VPN or a firewall does that: turn the VPN off, or allow local network traffic in it, then try again.",
  );
}

/** What to say for it; null for any other error. The raw text stays in the logs. */
export function connectionBlockedText(raw: string | null | undefined): string | null {
  return connectionBlockedHere(raw) ? blockedHereText() : null;
}
