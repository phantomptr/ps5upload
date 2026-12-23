import { beforeEach, describe, expect, it, vi } from "vitest";

// A package in parts on the PS5 (#1317): the app hands the first part to the helper and never
// copies, joins or deletes anything.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/tauriEnv", () => ({ isTauriEnv: () => true }));
const api = vi.hoisted(() => ({
  fsDelete: vi.fn(async () => {}),
  fsCopy: vi.fn(async () => {}),
  fsMkdir: vi.fn(async () => {}),
  pkgInstall: vi.fn(async () => ({})),
  pkgInstallParts: vi.fn(),
}));
vi.mock("../api/ps5", () => ({
  ...api,
  fsListDir: vi.fn(async () => []),
  fsOpStatus: vi.fn(async () => ({ total_bytes: 0, bytes_copied: 0 })),
  pkgMetadataConsole: vi.fn(async () => null),
  toastPush: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../lib/ps5Transfers", () => ({ transferScreenBusy: () => false }));
const ask = vi.hoisted(() => vi.fn());
vi.mock("./installAsk", () => ({ askInstall: ask }));
vi.mock("./collection", () => ({ loadConsoleStates: vi.fn(async () => {}) }));

import { registerInstallEnqueuer, type EnqueueInstallInput } from "./consoleQueueBridge";
import { pkgLibraryStore } from "./pkgLibrary";

const HOST = "10.7.7.8";
const FIRST = "/mnt/usb0/Game_0.pkg";
const run = () => pkgLibraryStore(HOST).getState()._execConsoleParts(FIRST, HOST);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("install from parts on the PS5", () => {
  it("queues the first part as a set, without a new name", async () => {
    const seen: EnqueueInstallInput[] = [];
    registerInstallEnqueuer((input) => {
      seen.push(input);
      return { id: "q", done: Promise.resolve({ ok: true }) };
    });
    const rename = { name: "x", allLanguages: false };
    await pkgLibraryStore(HOST).getState().installFromConsolePath(FIRST, HOST, { sizeBytes: 9, parts: true, rename });
    await pkgLibraryStore(HOST).getState().installFromConsolePath("/data/a.pkg", HOST, { parts: false });
    expect(seen[0]).toMatchObject({ sizeBytes: 9 });
    expect(seen.map((s) => s.request)).toEqual([
      { via: "console-path", path: FIRST, parts: true },
      { via: "console-path", path: "/data/a.pkg" },
    ]);
  });

  it("is done when the helper saw it installed, unverified when nothing can confirm it", async () => {
    api.pkgInstallParts.mockResolvedValueOnce({ verdict: "installed", titleId: "PPSA00001" });
    expect(await run()).toEqual({ ok: true });
    api.pkgInstallParts.mockResolvedValueOnce({ verdict: "delivered", titleId: "" });
    expect(await run()).toMatchObject({ ok: true, unverified: true });
    expect(api.fsCopy).not.toHaveBeenCalled();
    expect(api.fsDelete).not.toHaveBeenCalled();
    expect(api.pkgInstall).not.toHaveBeenCalled();
  });

  it("replaces an installed game only after a yes", async () => {
    api.pkgInstallParts.mockRejectedValue(new Error("payload rejected PKG_INSTALL: pkg_install_already_installed"));
    ask.mockResolvedValue(false);
    expect((await run()).ok).toBe(false);
    expect(api.pkgInstallParts).toHaveBeenCalledTimes(1);
    ask.mockResolvedValue(true);
    await run();
    expect(api.pkgInstallParts.mock.calls.map((c) => c[3])).toEqual([false, false, true]);
  });

  it("says what is wrong with the set, and that an old helper needs an update", async () => {
    api.pkgInstallParts.mockRejectedValueOnce(new Error("payload rejected PKG_INSTALL(x): pkg_part_missing: Game_2.pkg"));
    expect((await run()).message).toContain("Game_2.pkg");
    api.pkgInstallParts.mockRejectedValueOnce(new Error("pkg_install_parts_unsupported"));
    expect((await run()).message).toMatch(/update the helper/i);
    expect(api.fsDelete).not.toHaveBeenCalled();
  });
});
