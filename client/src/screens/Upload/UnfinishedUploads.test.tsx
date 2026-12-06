import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const listUnfinished = vi.fn();
vi.mock("../../api/unfinished", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/unfinished")>();
  return { ...actual, listUnfinished: (...a: unknown[]) => listUnfinished(...a) };
});

import { UnfinishedUploads, notInQueue } from "./UnfinishedUploads";
import type { UnfinishedUpload } from "../../api/unfinished";

const job = (txId: string): UnfinishedUpload => ({
  txId,
  dest: `/data/homebrew/${txId.slice(0, 4)}`,
  singleFile: false,
  running: false,
  filesDone: 1,
  filesTotal: 2,
  bytesDone: 10,
  bytesTotal: 20,
  lastWriteMs: 0,
});

describe("Unfinished uploads on this PS5 (#1120)", () => {
  it("is closed until opened and asks the PS5 nothing before", () => {
    const html = renderToStaticMarkup(<UnfinishedUploads host="192.168.1.9" />);
    expect(html).toContain("Unfinished uploads on this PS5");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Resume from");
    expect(listUnfinished).not.toHaveBeenCalled();
  });

  it("shows nothing without a console", () => {
    expect(renderToStaticMarkup(<UnfinishedUploads />)).toBe("");
  });

  it("leaves out what the queue already holds (case-insensitively)", () => {
    const a = "a".repeat(32);
    const b = "b".repeat(32);
    expect(notInQueue([job(a), job(b)], new Set([b])).map((j) => j.txId)).toEqual([a]);
    expect(notInQueue([job(a)], new Set(["A".repeat(32).toLowerCase()]))).toEqual([]);
  });
});
