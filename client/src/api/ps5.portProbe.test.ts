import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { portProbe } from "./ps5";
import { resetHelperSendGate } from "../lib/helperSendGate";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("../lib/tauriEnv", () => ({ isTauriEnv: () => true }));

const mockedInvoke = vi.mocked(invoke);

/** #1265: on the desktop the loader port is checked through the engine, which leaves a loader
 *  that just came up alone while the console loads its own boot list. */
describe("portProbe on the desktop", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    mockedInvoke.mockReset();
    fetchMock.mockReset();
    resetHelperSendGate();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks the engine for the loader port, not its own socket", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ open: true, checked: false, error: "not checked: a helper is being sent or is still starting" }),
        { status: 200 },
      ),
    );
    const r = await portProbe("10.0.0.2", 9021);
    expect(r.open).toBe(true);
    expect(r.error).toMatch(/^not checked/);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/ps5/port-check?ip=10.0.0.2&port=9021");
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("falls back to its own check when the engine does not answer", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    mockedInvoke.mockResolvedValue({ open: false, error: "connection refused" });
    const r = await portProbe("10.0.0.2", 9021);
    expect(r).toEqual({ open: false, error: "connection refused" });
    expect(mockedInvoke).toHaveBeenCalledWith("port_check", { ip: "10.0.0.2", port: 9021 });
  });

  it("checks any other port itself, as before", async () => {
    mockedInvoke.mockResolvedValue({ open: true });
    const r = await portProbe("10.0.0.2", 9120);
    expect(r.open).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
