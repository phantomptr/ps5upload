import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("react-router", async (orig) => ({ ...(await orig<typeof import("react-router")>()), useNavigate: () => () => {} }));

const ROOT = "/mnt/usb0/ps5upload-dumps";
const ADDON = "EP0001-PPSA01234_00-SOUNDTRACK000001-ac";
/** The folders in ROOT, and the files the console says are there. */
const drive_ = vi.hoisted(() => ({ dirs: [] as string[], files: new Set<string>(), finished: new Set<string>() }));

vi.mock("../../api/ps5", async (orig) => ({
  ...(await orig<typeof import("../../api/ps5")>()),
  listVolumes: vi.fn(async () => [{ path: "/mnt/usb0", total_bytes: 9e11, free_bytes: 5e11, fs_type: "exfatfs" }]),
  fsListDir: vi.fn(async () => drive_.dirs.map((name) => ({ name, kind: "dir", size: 0, mtime: 5 }))),
  fsPathExists: vi.fn(async (_addr: string, path: string) => drive_.files.has(path)),
  fsReadPreview: vi.fn(async (_addr: string, path: string) => {
    if (!drive_.finished.has(path)) throw new Error("ENOENT");
    return { base64: btoa(JSON.stringify({ title_id: "PPSA01234", files: 3 })) };
  }),
  fsOpStatus: vi.fn(async () => ({ total_bytes: 0 })),
}));

import { listDumps } from "../../api/appDump";
import { drive } from "../../test-utils/drive";
import { dumpFolder, useAppDumpStore } from "../../state/appDump";
import { DumpOptions } from "./DumpThisGame";

const JOURNAL = ".ps5u-dump-journal";

describe("a dump on the PS5's drive that was cut off", () => {
  beforeEach(() => {
    drive_.dirs = ["PPSA01234-app"];
    drive_.files.clear();
    drive_.finished.clear();
  });
  const only = async () => (await listDumps("10.0.0.2", ROOT))[0];
  const startDisabled = async () => {
    const d = drive(DumpOptions, { host: "10.0.0.2", titleId: "PPSA01234", name: "Game" });
    await d.settle();
    await d.settle();
    return d.find((p) => p["data-testid"] === "dump-start").disabled;
  };

  it("can go on when the helper kept what arrived", async () => {
    drive_.files.add(`${ROOT}/PPSA01234-app/${JOURNAL}`);
    expect(await only()).toMatchObject({ incomplete: true, goesOn: true });
    expect(await startDisabled()).toBe(false);
  });

  it("can't when nothing says what arrived: an older helper's, or another tool's", async () => {
    expect(await only()).toMatchObject({ incomplete: true, goesOn: false });
    expect(await startDisabled()).toBe(true);
  });

  it("is refused as before when it is finished", async () => {
    drive_.finished.add(`${ROOT}/PPSA01234-app/dump-info.json`);
    expect(await only()).toMatchObject({ files: 3, incomplete: false, goesOn: false });
    expect(await startDisabled()).toBe(true);
  });

  it("goes on with the add-ons when only those were cut off", async () => {
    drive_.finished.add(`${ROOT}/PPSA01234-app/dump-info.json`);
    drive_.dirs.push(ADDON, "EP0001-PPSA09999_00-SOUNDTRACK000001-ac");
    drive_.files.add(`${ROOT}/EP0001-PPSA09999_00-SOUNDTRACK000001-ac/${JOURNAL}`); // another game's
    expect(await only()).toMatchObject({ goesOn: false });
    drive_.files.add(`${ROOT}/${ADDON}/${JOURNAL}`);
    expect(await only()).toMatchObject({ files: 3, incomplete: true, goesOn: true });
    expect(await startDisabled()).toBe(false);
  });

  it("says so where the dump was stopped", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "cancelled" }), { status: 409 })));
    drive_.files.add(`${ROOT}/PPSA01234-app/${JOURNAL}`);
    useAppDumpStore.getState().add("10.0.0.2", "Game", { titleId: "PPSA01234", dest: ROOT, decrypt: false, fself: false, dlc: true });
    await vi.waitFor(() =>
      expect(useAppDumpStore.getState().jobs[0]).toMatchObject({ state: "cancelled", keptOn: `${ROOT}/PPSA01234-app` }),
    );
    vi.unstubAllGlobals();
  });

  it("names the folder as the helper does", () => {
    expect(dumpFolder({ dest: "/data/d/", titleId: "PPSA01234" })).toBe("/data/d/PPSA01234-app");
    expect(dumpFolder({ dest: "/data/d", titleId: "CUSA00001" })).toBe("/data/d/CUSA00001");
  });
});
