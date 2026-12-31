import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("./invokeLogged", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { humanizeJobErrorReason, jobStatus } from "../api/ps5";
import { streamErrorMessage } from "../screens/Play/streamErrors";
import { loaderHint } from "../state/helperSendRuntime";
import type { Translator } from "../state/lang";
import { closedPortText, systemBlocks } from "./consoleCheck";
import { BLOCKED_HERE, blockedHereText, connectionBlockedHere, connectionBlockedText } from "./connectionBlocked";
import { humanizeCaught, humanizePs5Error } from "./humanizeError";
import { payloadSendRefusalText } from "./payloadSendRefusal";
import { recoveryResendsHelper } from "./uploadRecovery";

const WINDOWS =
  "connect 192.168.1.5:9021: An attempt was made to access a socket in a way forbidden by its access permissions. (os error 10013)";
const tr = ((_k: string, _v: unknown, fallback: string) => fallback) as unknown as Translator;
afterEach(() => vi.unstubAllGlobals());

describe("a connection this computer refused (#1450)", () => {
  it.each([
    ["Windows", WINDOWS],
    ["Windows, in German", "connect 192.168.1.5:9021: Der Zugriff auf einen Socket war unzulässig. (os error 10013)"],
    ["Windows, both ways to send", `${WINDOWS} (and no fallback: ${WINDOWS.replace("9021", "8084")})`],
    ["macOS", "connect 192.168.1.5:9021: Operation not permitted (os error 1)"],
    ["Linux", "connect 192.168.1.5:9115: Permission denied (os error 13)"],
    ["a transfer", "could not open an AVA1 session with the console: network: Permission denied (os error 13)"],
    ["Remote Play", "connecting for session init: Permission denied (os error 13)"],
    ["pairing", "connecting to 192.168.1.5:9295: Operation not permitted (os error 1)"],
  ])("%s", (_name, raw) => {
    expect(connectionBlockedHere(raw)).toBe(true);
    const text = humanizePs5Error(raw);
    expect(text).toMatch(/This computer blocked.*VPN.*firewall/);
    expect(text).not.toMatch(/elfldr|loader|os error/);
  });

  it.each([
    "connect 192.168.1.5:9021: Connection refused (os error 111)",
    "connect 192.168.1.5:9021: Connection reset by peer (os error 104)",
    "connect 192.168.1.5:9021: No connection could be made (os error 10061)",
    "connect 192.168.1.5:9021: x (os error 100130)",
    "open /home/me/game/eboot.bin: Permission denied (os error 13)",
    "saved connections: Permission denied (os error 13)",
    "bind 0.0.0.0:19113: An attempt was made to access a socket (os error 10013)",
    "",
  ])("is not told of %s", (raw) => {
    expect(connectionBlockedText(raw)).toBeNull();
  });

  it("is said wherever a connection can fail, never the PS5's loader", () => {
    const say = connectionBlockedText(WINDOWS);
    expect(loaderHint(WINDOWS, "192.168.1.5")).toBe(say);
    expect(payloadSendRefusalText(new Error(WINDOWS))).toBe(say);
    for (const kind of ["no-loader", "unreachable"] as const)
      expect(closedPortText(tr, "192.168.1.5", { kind, error: WINDOWS }, "")).toBe(say);
    expect(systemBlocks(WINDOWS, "")).toBe(true);
    expect(streamErrorMessage(tr as never, { code: "other", detail: WINDOWS } as never)).toBe(say);
    const coded = Object.assign(
      new Error("payload rejected FS_LIST_DIR: ava1_unreachable: could not open an AVA1 session with the console: network: x (os error 10013)"),
      { apiCode: "ava1_unreachable" },
    );
    expect(humanizeCaught(coded)).toBe(say);
  });

  it("names it for a failed transfer, and does not send the helper again for it", async () => {
    invoke.mockResolvedValue({
      status: "failed",
      error_reason: "ava1_unreachable",
      error: "could not open an AVA1 session with the console: network: x (os error 10013)",
    });
    const job = await jobStatus("1");
    expect(job).toMatchObject({ error: blockedHereText(), error_reason: BLOCKED_HERE });
    expect(job.error_detail).toContain("10013");
    expect(humanizeJobErrorReason(job.error_reason)).toBe(blockedHereText());
    expect(recoveryResendsHelper(job.error_reason)).toBe(false);
    expect(recoveryResendsHelper("ava1_unreachable")).toBe(true);
  });

  it("leaves a phone app's missing permission to its own words", () => {
    vi.stubGlobal("window", { isTauri: true });
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 17; Pixel)" });
    const raw = "connect 192.168.1.5:9021: Operation not permitted (os error 1)";
    expect(connectionBlockedHere(raw)).toBe(false);
    expect(loaderHint(raw, "192.168.1.5")).toContain("Permissions");
  });
});
