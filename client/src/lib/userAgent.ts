// The WebDAV User-Agent contract shared by the console and Minion web forms (the PC connection
// form sends the same `user_agent`: trimmed, "" clears it back to the helper's default).

/** What a blank User-Agent means on the console. */
export const DEFAULT_USER_AGENT = "ps5upload";
/** Longest User-Agent the console takes, in bytes (printable ASCII is one byte per character). */
export const MAX_USER_AGENT_BYTES = 256;

/** Both WebDAV flavours; every other protocol carries no User-Agent. */
export function isWebdavShareProto(proto: string | null | undefined): boolean {
  return proto === "webdav" || proto === "webdavs";
}

/**
 * Why a User-Agent cannot be saved, or null. The value is trimmed first (what is sent); the
 * remaining text must be printable ASCII only (0x20..0x7E: no CR/LF, tabs, controls or non-ASCII)
 * and at most 256 bytes. A blank value is fine: it means the default.
 */
export function userAgentProblem(value: string): "charset" | "too_long" | null {
  const v = value.trim();
  if (![...v].every((ch) => ch >= " " && ch <= "~")) return "charset";
  return v.length > MAX_USER_AGENT_BYTES ? "too_long" : null;
}
