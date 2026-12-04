import { describe, expect, it } from "vitest";
import { apiCodeOf, errorWithApiCode, knownApiCode } from "./apiError";
import { humanizeApiError, humanizeCaught, humanizePs5Error } from "./humanizeError";
import type { ApiError } from "../api/generated/engine";

// The engine's texts for a console that cannot be used (ps5upload-core mgmt.rs), as the console
// file routes send them: `payload rejected <LABEL>: <token>: <sentence>`.
const CONSOLE_STATES = [
  [
    "helper_not_ava1",
    "payload rejected FS_MKDIR(/data/x): helper_not_ava1: The PS5 helper is not running or is an old version. Press Send helper on the Connection screen, or start the ps5upload payload on the console with your payload loader.",
  ],
  [
    "not_paired",
    "payload rejected FS_MKDIR(/data/x): not_paired: This PS5 has not accepted this app yet. Pair it from the Connection screen.",
  ],
  [
    "console_rest_mode",
    "payload rejected FS_MKDIR(/data/x): console_rest_mode: The PS5 is in rest mode. Wake it, and the helper can be sent again.",
  ],
  [
    "ava1_unreachable",
    "payload rejected FS_MKDIR(/data/x): ava1_unreachable: The PS5 isn't answering: it's off, on another network, or in rest mode with its network features off.",
  ],
] as const;

describe("engine error codes", () => {
  it("knows only the engine's codes", () => {
    expect(knownApiCode("payload_rejected")).toBe("payload_rejected");
    expect(knownApiCode("not_found")).toBeNull(); // a status code (api_errors.rs), not ours
    expect(knownApiCode("toString")).toBeNull();
    expect(knownApiCode(0)).toBeNull();
    expect(knownApiCode(undefined)).toBeNull();
  });

  it("an Error carries a known code and keeps its message", () => {
    const e = errorWithApiCode("payload rejected FS_MKDIR(/x): kill_failed", "payload_rejected");
    expect(e.message).toBe("payload rejected FS_MKDIR(/x): kill_failed");
    expect(apiCodeOf(e)).toBe("payload_rejected");
    expect(apiCodeOf(errorWithApiCode("x", "redirect_refused"))).toBeNull();
    expect(apiCodeOf(new Error("x"))).toBeNull();
    expect(apiCodeOf("x")).toBeNull();
  });

  it("by code, a console that cannot be used reads as it did by text", () => {
    for (const [code, error] of CONSOLE_STATES) {
      const body: ApiError = { code, error };
      expect(humanizeApiError(body)).toBe(humanizePs5Error(error));
      expect(humanizeCaught(errorWithApiCode(error, code))).toBe(humanizePs5Error(error));
    }
  });

  it("by code, a path in the label is not read as the reason", () => {
    const error =
      "payload rejected FS_MKDIR(/data/EACCES copy): not_paired: This PS5 has not accepted this app yet. Pair it from the Connection screen.";
    // The text rules see "EACCES" in the path and say the drive refused the write.
    expect(humanizePs5Error(error)).not.toContain("not accepted");
    expect(humanizeApiError({ error, code: "not_paired" })).toContain(
      "not_paired: This PS5 has not accepted this app yet.",
    );
  });

  it("a helper refusal is worded by its reason token, as before", () => {
    for (const error of [
      "payload rejected FS_READ(/system/x): fs_read_path_not_allowed",
      "payload rejected FS_UNMOUNT(/mnt/x): fs_unmount_busy",
      "payload rejected FS_LIST_DIR(/data/x): fs_list_dir_opendir_errno_13",
    ]) {
      expect(humanizeApiError({ error, code: "payload_rejected" })).toBe(humanizePs5Error(error));
    }
  });

  it("no code, or one this app does not know, is the text alone", () => {
    const error = "payload rejected FS_MKDIR(/data/x): fs_mkdir_failed";
    expect(humanizeApiError({ error })).toBe(humanizePs5Error(error));
    expect(humanizeApiError({ error, code: null })).toBe(humanizePs5Error(error));
    expect(humanizeApiError({ error, code: "from_a_newer_engine" })).toBe(humanizePs5Error(error));
    expect(humanizeCaught(new Error(error))).toBe(humanizePs5Error(error));
  });
});
