import { describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));

import {
  DiscardRefused,
  discardUnfinished,
  fromWire,
  listUnfinished,
  startTransferDirRecover,
} from "./unfinished";

const TX = "0123456789abcdef0123456789abcdef";

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("unfinished uploads (#1120)", () => {
  it("reads the engine's entries and drops ones it cannot use", () => {
    expect(
      fromWire({
        tx_id: TX,
        dest: "/data/homebrew/Game",
        running: false,
        files_done: 3,
        files_total: 10,
        bytes_done: 300,
        bytes_total: 1000,
        last_write_ms: 1_700_000_000_000,
      }),
    ).toEqual({
      txId: TX,
      dest: "/data/homebrew/Game",
      singleFile: false,
      running: false,
      filesDone: 3,
      filesTotal: 10,
      bytesDone: 300,
      bytesTotal: 1000,
      lastWriteMs: 1_700_000_000_000,
    });
    expect(fromWire({ tx_id: "nope", dest: "/x" })).toBeNull();
    expect(fromWire({ tx_id: TX })).toBeNull();
  });

  it("asks the engine for the console's list", async () => {
    const f = vi.fn(async () =>
      reply(200, { supported: true, jobs: [{ tx_id: TX, dest: "/data/g" }, { tx_id: "bad" }] }),
    );
    const got = await listUnfinished("192.168.1.9", f as unknown as typeof fetch);
    expect(String((f.mock.calls[0] as unknown[])[0])).toBe(
      "http://engine/api/transfer/unfinished?addr=192.168.1.9",
    );
    expect(got.supported).toBe(true);
    expect(got.jobs.map((j) => j.txId)).toEqual([TX]);
  });

  it("says when the helper is too old", async () => {
    const f = vi.fn(async () => reply(200, { supported: false, jobs: [] }));
    expect(await listUnfinished("192.168.1.9", f as unknown as typeof fetch)).toEqual({
      supported: false,
      jobs: [],
    });
  });

  it("passes a refused discard's reason on", async () => {
    const f = vi.fn(async () => reply(409, { error: "running", reason: "running" }));
    const e = await discardUnfinished("192.168.1.9", TX, f as unknown as typeof fetch).catch((x) => x);
    expect(e).toBeInstanceOf(DiscardRefused);
    expect((e as DiscardRefused).reason).toBe("running");
    const body = JSON.parse(String(((f.mock.calls[0] as unknown[])[1] as RequestInit).body));
    expect(body).toEqual({ addr: "192.168.1.9", tx_id: TX });
  });

  it("starts the resume as a folder upload with recover set, under the upload's id", async () => {
    const f = vi.fn(async () => reply(202, { job_id: "j1" }));
    const id = await startTransferDirRecover("/Volumes/B/Game", "/data/homebrew/Game", "192.168.1.9", TX, ["*.tmp"], 0, f);
    expect(id).toBe("j1");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://engine/api/transfer/dir");
    expect(JSON.parse(String(init.body))).toEqual({
      src_dir: "/Volumes/B/Game",
      dest_root: "/data/homebrew/Game",
      addr: "192.168.1.9",
      tx_id: TX,
      excludes: ["*.tmp"],
      bandwidth_cap_mbps: null,
      recover: true,
    });
  });
});
