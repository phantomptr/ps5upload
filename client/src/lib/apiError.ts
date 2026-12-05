/** The engine's error codes (`ApiErrorCode`, engine/crates/ps5upload-engine/src/api_types.rs).
 *
 *  A route that knows what kind of failure it has answers `{ error, code }`; `error` is the text
 *  it always sent, so a reader that ignores `code` sees no change. The code travels on the thrown
 *  Error as `apiCode`, for `humanizeCaught` to word it by the code first. */
import type { ApiErrorCode } from "../api/generated/engine";

export type { ApiErrorCode };

/** An engine error body, or the parts of one a caller has. */
export interface ApiErrorLike {
  error: string;
  code?: string | null;
}

/** Every code, for checking a value from the wire. Being a Record keeps it complete: a code added
 *  in Rust fails `tsc` here until it is listed. */
const KNOWN: Record<ApiErrorCode, true> = {
  payload_rejected: true,
  helper_not_ava1: true,
  not_paired: true,
  console_rest_mode: true,
  ava1_unreachable: true,
};

/** `code` when it is one this app knows; null for none, another kind of code, or a newer one. */
export function knownApiCode(code: unknown): ApiErrorCode | null {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(KNOWN, code)
    ? (code as ApiErrorCode)
    : null;
}

/** An Error with this message, carrying the engine's code when it is a known one. */
export function errorWithApiCode(message: string, code: unknown): Error {
  const e = new Error(message);
  const known = knownApiCode(code);
  if (known) (e as Error & { apiCode?: ApiErrorCode }).apiCode = known;
  return e;
}

/** The code a caught error carries (see {@link errorWithApiCode}), if any. */
export function apiCodeOf(e: unknown): ApiErrorCode | null {
  if (!e || typeof e !== "object") return null;
  return knownApiCode((e as { apiCode?: unknown }).apiCode);
}
