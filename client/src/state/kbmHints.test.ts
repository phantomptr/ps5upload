import { beforeEach, expect, it, vi } from "vitest";

const saved = new Map<string, string>();
vi.mock("../lib/safeStorage", () => ({
  safeGetItem: (k: string) => saved.get(k) ?? null,
  safeSetItem: (k: string, v: string) => void saved.set(k, v),
}));

beforeEach(() => {
  saved.clear();
  vi.resetModules();
});

const store = async () => (await import("./kbm")).useKbmStore;

it("the way-out card comes twice at most, also over restarts (#1425)", async () => {
  let s = await store();
  expect(s.getState().takeAttemptHint()).toBe(true);
  vi.resetModules();
  s = await store();
  expect(s.getState().takeAttemptHint()).toBe(true);
  expect(s.getState().takeAttemptHint()).toBe(false);
});

it("never for someone who knows the way out", async () => {
  let s = await store();
  s.getState().markReleaseKnown();
  expect(s.getState().takeAttemptHint()).toBe(false);
  vi.resetModules();
  s = await store();
  expect(s.getState().takeAttemptHint()).toBe(false);
});
