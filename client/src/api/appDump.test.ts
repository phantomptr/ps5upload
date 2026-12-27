import { afterEach, describe, expect, it, vi } from "vitest";

import { appDump, dumpSize } from "./appDump";
import { fsListDir } from "./ps5";

vi.mock("./ps5", async (original) => ({ ...(await original<typeof import("./ps5")>()), fsListDir: vi.fn() }));

describe("appDump request", () => {
  afterEach(() => vi.unstubAllGlobals());
  const ok = () => new Response(JSON.stringify({ path: "/x/PPSA01234-app", files: 3, bytes: 9 }), { status: 200 });

  // #1263
  it("sends to_computer only for a dump to the computer", async () => {
    const f = vi.fn(async () => ok());
    vi.stubGlobal("fetch", f);
    const base = { titleId: "PPSA01234", dest: "/mnt/usb0/ps5upload-dumps", decrypt: false, fself: false, dlc: true };
    await appDump("10.0.0.2", base, 7);
    expect(JSON.parse(String((f.mock.calls[0] as unknown[])[1] && ((f.mock.calls[0] as unknown[])[1] as RequestInit).body))).not.toHaveProperty("to_computer");
    const r = await appDump("10.0.0.2", { ...base, toComputer: "/Users/a/Games" }, 8);
    const body = JSON.parse(String(((f.mock.calls[1] as unknown[])[1] as RequestInit).body));
    expect(body.to_computer).toBe("/Users/a/Games");
    expect(body.op_id).toBe(8);
    expect(r.files).toBe(3);
  });
});

describe("about how much a dump takes (#1380)", () => {
  const f = (name: string, size: number) => ({ name, kind: "file", size, mtime: 0 });
  const d = (name: string) => ({ name, kind: "dir", size: 0, mtime: 0 });
  const tree = (t: Record<string, unknown[]>) =>
    vi.mocked(fsListDir).mockImplementation((async (_a: string, p: string) => {
      if (!t[p]) throw new Error("fs_list_dir_errno_2");
      return t[p];
    }) as never);
  const T: Record<string, unknown[]> = {
    "/mnt/ext0/user/app/PPSA01234": [f("app.pkg", 1000), f("app.json", 7)],
    "/user/patch/PPSA01234": [f("patch.pkg", 200)],
    "/mnt/ext0/user/addcont/PPSA01234": [d("DLC0000000000001"), d("DLC0000000000002")],
    "/mnt/ext0/user/addcont/PPSA01234/DLC0000000000001": [f("ac.pkg", 30)],
  };
  it("adds up the game's packages on every drive, with its add-ons when they are wanted", async () => {
    tree(T);
    expect(await dumpSize("h", "PPSA01234", true)).toBe(1230);
    expect(await dumpSize("h", "PPSA01234", false)).toBe(1200);
  });
  it("says nothing for a game that has no package there", async () => {
    tree({ "/user/app/PPSA01234": [d("sce_sys"), f("mount.lnk", 24)], "/user/patch/PPSA01234": [f("patch.pkg", 200)] });
    expect(await dumpSize("h", "PPSA01234", true)).toBeNull();
    tree({});
    expect(await dumpSize("h", "PPSA01234", true)).toBeNull();
  });
});
