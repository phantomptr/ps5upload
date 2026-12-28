import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ healthScan: vi.fn() }));
vi.mock("../api/ps5", () => api);

import {
  answered,
  healthFor,
  healthProblems,
  KEPT_HEALTH_KEY,
  keptHealth,
  scanHealth,
  scanHealthIfStale,
  useHealthStore,
} from "./health";

const A = "10.0.0.5";
const report = (checks: Array<{ id: string; status: string }>) => ({
  addr: A,
  duration_ms: 1,
  checks: checks.map((c) => ({
    title: c.id,
    category: "network",
    detail: "",
    remedy: "",
    ...c,
  })),
  summary: { pass: 0, warn: 0, fail: 0, skip: 0 },
});
const at = () => healthFor(useHealthStore.getState(), A);

const kept = new Map<string, string>();
vi.stubGlobal("window", {
  localStorage: {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
    clear: () => kept.clear(),
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  useHealthStore.setState({ byHost: {} });
  kept.clear();
});

describe("health, shared by Home and the Health screen", () => {
  it("keeps the last report per console with when it was taken", async () => {
    api.healthScan.mockResolvedValue(report([{ id: "a", status: "pass" }]));
    await scanHealth(A, 1000);
    expect(at()).toMatchObject({
      scanning: false,
      scannedAtMs: 1000,
      error: null,
    });
    expect(at()?.report?.checks).toHaveLength(1);
  });

  it("does not scan again while a report is fresh, and does once it is old", async () => {
    api.healthScan.mockResolvedValue(report([]));
    await scanHealthIfStale(A, 60_000, 1000);
    await scanHealthIfStale(A, 60_000, 30_000);
    expect(api.healthScan).toHaveBeenCalledTimes(1);
    await scanHealthIfStale(A, 60_000, 70_000);
    expect(api.healthScan).toHaveBeenCalledTimes(2);
  });

  it("one scan at a time per console", async () => {
    let release: (v: unknown) => void = () => {};
    api.healthScan.mockImplementation(() => new Promise((r) => (release = r)));
    const first = scanHealth(A);
    await scanHealth(A);
    expect(api.healthScan).toHaveBeenCalledTimes(1);
    release(report([]));
    await first;
  });

  it("keeps the previous report when a scan fails, and says why", async () => {
    api.healthScan.mockResolvedValueOnce(report([{ id: "a", status: "pass" }]));
    await scanHealth(A);
    api.healthScan.mockRejectedValueOnce(new Error("engine gone"));
    await scanHealth(A);
    expect(at()?.report?.checks).toHaveLength(1);
    expect(at()?.error).toContain("engine gone");
  });

  it("lists what needs attention, problems before warnings", () => {
    const r = report([
      { id: "ok", status: "pass" },
      { id: "warned", status: "warn" },
      { id: "na", status: "skip" },
      { id: "broken", status: "fail" },
    ]);
    expect(healthProblems(r as never).map((c) => c.id)).toEqual([
      "broken",
      "warned",
    ]);
    expect(healthProblems(null)).toEqual([]);
  });
});

describe("healthProblems with a malformed report", () => {
  it("is no problems, not a crash, when the report has no list", () => {
    expect(healthProblems({} as never)).toEqual([]);
    expect(healthProblems(null)).toEqual([]);
  });
});

it("knows a report made while the PS5 was away", () => {
  expect(answered(report([{ id: "mgmt_reachable", status: "pass" }]) as never)).toBe(true);
  expect(answered(report([{ id: "mgmt_reachable", status: "fail" }]) as never)).toBe(false);
  expect(answered(null)).toBe(false);
});

describe("the last check, kept for a PS5 that has crashed since (#1382)", () => {
  const up = { id: "mgmt_reachable", status: "pass" };
  const bad = { id: "ps4_addon_ids", status: "warn" };

  it("is there after a restart of the app, with its date", async () => {
    api.healthScan.mockResolvedValue(report([up, bad]));
    await scanHealth(A, 5000);
    useHealthStore.setState({ byHost: {} });
    expect(keptHealth(`${A}:9113`)?.at).toBe(5000);
    expect(healthProblems(keptHealth(A)!.report).map((c) => c.id)).toEqual(["ps4_addon_ids"]);
    expect(keptHealth("10.0.0.6")).toBeNull();
  });

  it("is not replaced by a check that did not reach the PS5, nor by one that failed", async () => {
    api.healthScan.mockResolvedValue(report([up, bad]));
    await scanHealth(A, 5000);
    api.healthScan.mockResolvedValue(report([{ id: "mgmt_reachable", status: "fail" }]));
    await scanHealth(A, 6000);
    api.healthScan.mockRejectedValue(new Error("gone"));
    await scanHealth(A, 7000);
    // Gone in the middle of it: the rest was skipped, which is not "everything looks right".
    const cut = { id: "internal_free_space", status: "skip", detail_id: "storage_failed" };
    api.healthScan.mockResolvedValue(report([up, cut]));
    await scanHealth(A, 7500);
    expect(keptHealth(A)?.at).toBe(5000);
    api.healthScan.mockResolvedValue(report([up]));
    await scanHealth(A, 8000);
    expect(keptHealth(A)).toMatchObject({ at: 8000, report: { checks: [{ id: "mgmt_reachable" }] } });
  });

  it("keeps eight PS5s, the newest, and survives what it can't read", async () => {
    api.healthScan.mockResolvedValue(report([up]));
    for (let i = 1; i <= 9; i++) await scanHealth(`10.0.1.${i}`, i);
    expect(keptHealth("10.0.1.1")).toBeNull();
    expect(keptHealth("10.0.1.9")?.at).toBe(9);
    for (const junk of ["{", "null", '{"10.0.0.5":null}', '{"10.0.0.5":{"at":1,"report":{}}}', '{"10.0.0.5":{"at":1,"report":{"checks":[null]}}}']) {
      kept.set(KEPT_HEALTH_KEY, junk);
      expect(keptHealth(A)).toBeNull();
    }
  });
});
