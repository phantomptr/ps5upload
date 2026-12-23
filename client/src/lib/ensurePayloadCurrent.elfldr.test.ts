import { beforeEach, describe, expect, it, vi } from "vitest";

// Sending the helper into a stuck elfldr only adds another connection it will never answer.
const payloadCheckMock = vi.fn();
const restoreMock = vi.fn();
const waitMock = vi.fn();
const swapMock = vi.fn();
const errorLog = vi.fn();

vi.mock("./tauriEnv", () => ({ isTauriEnv: () => false }));
vi.mock("./appVersion", () => ({ getAppVersion: async () => "5.37.1" }));
vi.mock("../api/ps5", () => ({
  payloadCheck: (...a: unknown[]) => payloadCheckMock(...a),
  bundledPayloadPath: vi.fn(),
  sendPayload: vi.fn(),
}));
vi.mock("./restoreMainPayload", () => ({ engineSendsHelper: (...a: unknown[]) => restoreMock(...a) }));
vi.mock("./elfldrGuard", () => ({
  waitForLoader: (...a: unknown[]) => waitMock(...a),
  swapElfldr: (...a: unknown[]) => swapMock(...a),
  STUCK_LOADER_MESSAGE: "elfldr is stuck",
  LISTENER_LOADER_HINT: "",
}));
vi.mock("../state/logs", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: (...a: unknown[]) => errorLog(...a) } }));

import { useUploadSettingsStore } from "../state/uploadSettings";
import { ensurePayloadCurrent, resetEnsurePayloadState } from "./ensurePayloadCurrent";

beforeEach(() => {
  // Reconnect automatically switched on by the person: how unattended sends behave then.
  useUploadSettingsStore.setState({ autoRedeployOnWake: true });
  [payloadCheckMock, restoreMock, waitMock, swapMock, errorLog].forEach((m) => m.mockReset());
  resetEnsurePayloadState();
});

/** Runs `run` on a fake clock, so the helper's boot wait (1.5 s, then 1 s polls) passes at once. */
async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const p = run();
    await vi.advanceTimersByTimeAsync(1_600);
    return await p;
  } finally {
    vi.useRealTimers();
  }
}

describe("the helper and the console's elfldr", () => {
  it("does not send into a loader that stays stuck, and says why", async () => {
    payloadCheckMock.mockResolvedValue({ reachable: false });
    waitMock.mockResolvedValue("stuck");
    expect(await ensurePayloadCurrent("10.0.0.5", undefined, true)).toBe("no-push");
    expect(restoreMock).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith("payload", expect.stringContaining("elfldr is stuck"));
  });

  it("sends once the loader answers, and leaves the PS5's loader alone (#903)", async () => {
    payloadCheckMock
      .mockResolvedValueOnce({ reachable: false })
      .mockResolvedValue({ reachable: true, payloadVersion: "5.37.1" });
    waitMock.mockResolvedValue("healthy");
    expect(await onFakeClock(() => ensurePayloadCurrent("10.0.0.5", undefined, true))).toBe("pushed");
    expect(restoreMock).toHaveBeenCalledTimes(1);
    expect(swapMock).not.toHaveBeenCalled();
  });

  it("does nothing to the loader of a PS5 whose helper is current", async () => {
    payloadCheckMock.mockResolvedValue({ reachable: true, payloadVersion: "5.37.1" });
    expect(await ensurePayloadCurrent("10.0.0.5")).toBe("current");
    expect(swapMock).not.toHaveBeenCalled();
    expect(waitMock).not.toHaveBeenCalled();
  });

  it("sends as it always has when the check can't tell (an older engine)", async () => {
    payloadCheckMock
      .mockResolvedValueOnce({ reachable: false })
      .mockResolvedValue({ reachable: true, payloadVersion: "5.37.1" });
    waitMock.mockResolvedValue("unknown");
    expect(await onFakeClock(() => ensurePayloadCurrent("10.0.0.5", undefined, true))).toBe("pushed");
    expect(restoreMock).toHaveBeenCalledTimes(1);
  });
});
