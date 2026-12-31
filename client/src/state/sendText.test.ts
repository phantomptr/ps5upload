import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.stubGlobal("window", {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});

import { SendTextError, sendTextApi, type SendTextState } from "../api/sendText";
import { followSendText, layoutFor, useSendTextStore } from "./sendText";

const st = (state: SendTextState["state"], typed: number, err: string | null = null): SendTextState => ({ state, typed, total: 3, err });
const calls: Array<{ url: string; method: string; body: unknown }> = [];
let answers: Array<{ status?: number; body: unknown } | "down"> = [];

beforeEach(() => {
  calls.length = 0;
  store.clear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body as string) : null });
    const a = answers.shift();
    if (!a || a === "down") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  });
});
afterEach(() => {
  answers = [];
});

describe("send text", () => {
  it("the person's keyboard type wins over what the PS5 says; one the engine doesn't know doesn't count", () => {
    const known = [{ id: "us" }, { id: "de" }];
    expect(layoutFor({}, "10.0.0.2", known, null)).toBe("");
    expect(layoutFor({}, "10.0.0.2", known, "de")).toBe("de");
    expect(layoutFor({ "10.0.0.2": "us" }, "10.0.0.2:9120", known, "de")).toBe("us");
    expect(layoutFor({ "10.0.0.2": "xx" }, "10.0.0.2", known, "de")).toBe("de");
  });

  it("remembers the keyboard type per PS5, and never the text", async () => {
    useSendTextStore.getState().setLayout("10.0.0.2", "de");
    answers = [{ body: st("starting", 0) }];
    await sendTextApi.start("10.0.0.2", "Hunter2", "de", false);
    expect(calls[0]).toMatchObject({ method: "POST", body: { host: "10.0.0.2", text: "Hunter2", layout: "de", enter: false } });
    expect(calls[0].url).not.toContain("Hunter2");
    expect([...store.values()]).toEqual(['{"10.0.0.2":"de"}']);
    expect(JSON.stringify(useSendTextStore.getState())).not.toContain("Hunter2");
  });

  it("follows the typing to its end, over a status that got lost", async () => {
    answers = [{ body: st("typing", 1) }, "down", { body: st("typing", 2) }, { body: st("done", 3) }];
    const seen: number[] = [];
    const end = await followSendText("10.0.0.2", st("starting", 0), (s) => seen.push(s.typed), 1);
    expect(end.state).toBe("done");
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it("gives up when the engine is gone", async () => {
    answers = [];
    await expect(followSendText("10.0.0.2", st("typing", 1), () => {}, 1)).rejects.toThrow();
    expect(calls).toHaveLength(5);
  });

  it("a refusal comes with its code, and Stop is a DELETE", async () => {
    answers = [{ status: 409, body: { ok: false, error: "in_use_elsewhere" } }, { body: { ok: true, running: true } }];
    const e = await sendTextApi.start("h", "a", "us", true).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SendTextError);
    expect((e as SendTextError).code).toBe("in_use_elsewhere");
    await sendTextApi.stop("h");
    expect(calls[1]).toMatchObject({ method: "DELETE" });
  });
});
