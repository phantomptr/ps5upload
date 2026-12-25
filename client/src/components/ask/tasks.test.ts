import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { Translator } from "../../state/lang";
import { useUploadQueueStore, type QueueItem } from "../../state/uploadQueue";
import { taskFor } from "./tasks";

const HOST = "192.168.1.10";
const tr = ((_k: string, _v: unknown, fallback: string) => fallback) as unknown as Translator;
const run = (kind: "pause" | "resume") =>
  taskFor(kind, { tr, navigate: (() => {}) as never, id: "a", host: HOST, name: "Pro", game: null })!.run();
const row = (id: string, over: Partial<QueueItem> = {}) =>
  ({ id, sourceKind: "file", status: "pending", addr: `${HOST}:9113`, displayName: id, ...over }) as QueueItem;
const paused = () => useUploadQueueStore.getState().items.map((i) => i.paused ?? null);

beforeEach(() => {
  useUploadQueueStore.setState({ isLeader: true, loaded: true, running: true, runningHosts: { [HOST]: true }, startHost: async () => {} });
});

describe("the Ask bar's Pause and Resume", () => {
  it("Pause holds what waits as well, and Resume lets go of just that", async () => {
    useUploadQueueStore.setState({ items: [row("mine", { paused: "user" }), row("a", { status: "running" }), row("b")] });
    expect(await run("pause")).toBe("Done.");
    expect(paused()).toEqual(["user", "all", "all"]);
    expect(await run("resume")).toBe("Done.");
    expect(paused()).toEqual(["user", null, null]);
    expect(await run("resume")).toBe("There is nothing to do.");
  });
});
