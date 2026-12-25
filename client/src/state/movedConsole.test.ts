import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { discoverPs5, sameConsole, moveEngineQueue, moveAutomations } = vi.hoisted(() => ({
  moveAutomations: vi.fn(async () => 0),
  discoverPs5: vi.fn(),
  sameConsole: vi.fn(),
  moveEngineQueue: vi.fn(async () => 0),
}));
vi.mock("../api/ps5", async (importOriginal) => ({ ...(await importOriginal<typeof import("../api/ps5")>()), discoverPs5 }));
vi.mock("../api/ava1", async (importOriginal) => ({ ...(await importOriginal<typeof import("../api/ava1")>()), sameConsole }));
vi.mock("../api/engineQueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/engineQueue")>()),
  moveEngineQueue,
}));

vi.mock("../api/automations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/automations")>()),
  moveAutomations,
}));

import { installWindowStub } from "../test-utils/storage";
import { useConnectionStore } from "./connection";
import { lookForConsole, moveActiveConsole, moveSavedConsole, useMovedConsoleStore } from "./movedConsole";
import { useRosterStore } from "./roster";

const H = "192.168.1.20";
const at = (ip: string, more: object = {}) => ({ ip, all_ips: [ip], services: [], hostname: null, loader_port_open: false, payload_port_open: false, confidence: 100, likely_ps5: true, ...more });

beforeEach(() => {
  installWindowStub();
  [discoverPs5, sameConsole, moveEngineQueue, moveAutomations].forEach((m) => m.mockClear());
  useMovedConsoleStore.setState({ offer: null, looking: false, lastLookAt: {} });
  useRosterStore.setState({
    profiles: [{ id: "a", name: "Living Room PS5", host: H, wake_credential: "123", settings: { auto_bring_up: true } }],
    active_id: "a",
  });
  useConnectionStore.getState().setHost(H);
  useConnectionStore.getState().setHostStatus(H, { payloadStatus: "down", power: "unreachable" });
});
afterEach(() => vi.unstubAllGlobals());

describe("Look for it", () => {
  it("asks the PS5s themselves only when a person pressed it", async () => {
    discoverPs5.mockResolvedValue({ candidates: [] });
    expect(await lookForConsole(H, true)).toBe("not-found");
    expect(discoverPs5).toHaveBeenLastCalledWith(3, true);
    await lookForConsole(H);
    expect(discoverPs5).toHaveBeenLastCalledWith(3, false);
  });

  it("offers the new address of one that restarted without its helper", async () => {
    discoverPs5.mockResolvedValue({ candidates: [at("192.168.1.99", { host_id: "AA" })] });
    sameConsole.mockResolvedValue("same");
    expect(await lookForConsole(H, true)).toBe("found");
    expect(sameConsole).toHaveBeenCalledWith(H, "192.168.1.99", "AA");
    expect(useMovedConsoleStore.getState().offer).toEqual({ from: H, to: "192.168.1.99" });
    // Offered, not switched to.
    expect(useRosterStore.getState().profiles[0].host).toBe(H);
  });

  it("one that is asleep where it was is said to be asleep", async () => {
    discoverPs5.mockResolvedValue({ candidates: [at(H, { power: "rest" })] });
    expect(await lookForConsole(H, true)).toBe("asleep");
    expect(useConnectionStore.getState().power).toBe("rest");
  });
});

describe("a saved PS5 at a new address", () => {
  it("keeps its entry, name, keys and settings; what waits for it follows", () => {
    moveSavedConsole("a", "192.168.1.99");
    const [p, ...rest] = useRosterStore.getState().profiles;
    expect(rest).toHaveLength(0);
    expect(p).toMatchObject({ id: "a", host: "192.168.1.99", name: "Living Room PS5", wake_credential: "123", settings: { auto_bring_up: true } });
    expect(moveEngineQueue).toHaveBeenCalledWith(H, "192.168.1.99");
    expect(moveAutomations).toHaveBeenCalledWith(H, "192.168.1.99");
  });

  it("an address another saved PS5 has selects that one, and moves nothing", () => {
    useRosterStore.setState((s) => ({ profiles: [...s.profiles, { id: "b", name: "Pro", host: "192.168.1.30" }] }));
    moveActiveConsole("192.168.1.30");
    expect(useRosterStore.getState().active_id).toBe("b");
    expect(useRosterStore.getState().profiles.map((p) => p.host)).toEqual([H, "192.168.1.30"]);
    expect(moveEngineQueue).not.toHaveBeenCalled();
  });
});
