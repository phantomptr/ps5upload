import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { checkDestinationFreeSpace, searchPS5, sendPayload } from "./ps5";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
// invokeLogged branches on isTauriEnv() to route to browserInvoke instead of
// the mocked Tauri invoke above; force the Tauri path so this mock is used.
vi.mock("../lib/tauriEnv", () => ({ isTauriEnv: () => true }));

const mockedInvoke = vi.mocked(invoke);

describe("checkDestinationFreeSpace", () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
  });

  it("compares against what can really be allocated, not raw free bytes", async () => {
    mockedInvoke.mockResolvedValue({
      volumes: [{ path: "/data", writable: true, is_placeholder: false, free_bytes: 100, total_bytes: 200, allocatable_bytes: 10 }],
    });
    const r = await checkDestinationFreeSpace("10.0.0.5", "/data/x", 50);
    expect(r).toMatchObject({ insufficient: true, freeBytes: 10, shortBy: 40 });
  });
});

describe("searchPS5", () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
  });

  it("paginates each scanned directory", async () => {
    mockedInvoke.mockImplementation(async (cmd, args) => {
      if (cmd === "ps5_volumes") {
        return {
          volumes: [
            {
              path: "/data",
              writable: true,
              is_placeholder: false,
            },
          ],
        };
      }
      if (cmd === "ps5_list_dir") {
        const req = args as { path: string; offset: number };
        if (req.path === "/data" && req.offset === 0) {
          return {
            truncated: true,
            entries: Array.from({ length: 256 }, (_, i) => ({
              name: `a${i}.bin`,
              kind: "file",
              size: 1,
            })),
          };
        }
        if (req.path === "/data" && req.offset === 256) {
          return {
            truncated: false,
            entries: [{ name: "target.pkg", kind: "file", size: 2 }],
          };
        }
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    const result = await searchPS5("192.168.1.2:9113", "*.pkg", 0);

    expect(result.hits).toEqual([
      {
        path: "/data/target.pkg",
        name: "target.pkg",
        size: 2,
        kind: "file",
      },
    ]);
    expect(result.scanned).toBe(257);
    expect(result.truncated).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledWith("ps5_list_dir", {
      addr: "192.168.1.2",
      path: "/data",
      offset: 256,
      limit: 256,
    });
  });
});

describe("sendPayload failures", () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
  });

  it("leaves a failure as the engine said it", async () => {
    mockedInvoke.mockResolvedValueOnce({ ok: false, error: "connect 10.0.0.2:9021: timeout" });
    await expect(sendPayload("10.0.0.2", "/h.elf")).rejects.toThrow("connect 10.0.0.2:9021: timeout");
  });

  it("says that an address which answers on every port isn't the PS5", async () => {
    mockedInvoke.mockResolvedValueOnce({ ok: false, error: "not_a_console: 10.0.0.2 answers on every port, so it isn't a PS5 (a VPN?); nothing was sent" });
    await expect(sendPayload("10.0.0.2", "/h.elf")).rejects.toThrow("10.0.0.2 answers on every port, so it isn't your PS5");
  });
});
