import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.hoisted(() => vi.fn());
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), call }));

import { ApiError } from "../api";
import { systemViewOf } from "../system/SystemSection";
import { t } from "../strings";
import { findPayloads, MAX_FILES, MAX_FOLDERS, MAX_PAGES, payloadPlaces, type PayloadFile, type PayloadScan } from "./model";
import { PayloadsView, type PayloadsViewProps } from "./Payloads";

const vol = (path: string, mount_from: string) => ({ path, mount_from, fs_type: "", total_bytes: 1, free_bytes: 1, writable: true });
const VOLUMES = [vol("/data", "/dev/ssd0.user"), vol("/mnt/usb0", "/dev/da0s1"), vol("/mnt/ext1", "/dev/nvme0"), vol("/system", "/dev/ssd0.system")];
const file = (name: string, size = 10) => ({ name, kind: "file", size, mtime: 1_790_000_000 });
const dir = (name: string) => ({ name, kind: "dir", size: 0, mtime: null });

type Listing = object[] | ApiError | ((offset: number) => object);
let tree: Record<string, Listing> = {};
const listed = () => call.mock.calls.filter((c) => c[0] === "/api/fs/list").map((c) => (c[1] as { path: string }).path);

beforeEach(() => {
  tree = {};
  call.mockReset();
  call.mockImplementation(async (route: string, body?: { path: string; offset: number }) => {
    if (route === "/api/volumes") return { volumes: VOLUMES };
    if (route !== "/api/fs/list" || !body) throw new Error(`unexpected ${route}`);
    const r = tree[body.path];
    if (!r) throw new ApiError(404, "fs_list_dir_opendir_errno_2");
    if (r instanceof ApiError) throw r;
    return typeof r === "function" ? r(body.offset) : { entries: r, more: false };
  });
});

describe("finding payloads", () => {
  it("looks in the payload folders and at the top of each drive, not in the drives' other folders", async () => {
    tree["/mnt/usb0"] = [file("b.bin"), dir("games"), file("film.mp4"), file("._b.bin"), { ...file("link.elf"), kind: "link" }];
    tree["/mnt/usb0/games"] = [file("no.elf")];
    tree["/mnt/usb0/ps5_autoloader"] = [file("a.elf"), file("autoload.txt")];
    tree["/data/ps5_autoloader"] = [file("A.ELF")];
    tree["/data/etaHEN/payloads"] = [file("c.elf")];
    const r = await findPayloads();
    expect(r.files.map((f) => f.path)).toEqual([
      "/data/ps5_autoloader/A.ELF",
      "/mnt/usb0/ps5_autoloader/a.elf",
      "/mnt/usb0/b.bin",
      "/data/etaHEN/payloads/c.elf",
    ]);
    expect(r.files[1]).toMatchObject({ name: "a.elf", folder: "/mnt/usb0/ps5_autoloader", drive: "/mnt/usb0", size: 10 });
    expect(listed()).not.toContain("/mnt/usb0/games");
    expect(r).toMatchObject({ unread: [], cut: false });
  });

  it("reads Payload Manager's storage two folders down and no deeper", async () => {
    const root = "/data/pldmgr/payloads";
    tree[root] = [dir("local"), dir("old")];
    tree[`${root}/old`] = [file("old.elf")];
    tree[`${root}/local`] = [dir("x y"), file("loose.elf")];
    tree[`${root}/local/x y`] = [file("x y.elf"), dir("deeper")];
    tree[`${root}/local/x y/deeper`] = [file("no.elf")];
    const r = await findPayloads();
    expect(r.files.map((f) => f.name)).toEqual(["loose.elf", "old.elf", "x y.elf"]);
    expect(listed()).not.toContain(`${root}/local/x y/deeper`);
  });

  it("takes only this PS5's drives, each once", () => {
    const paths = payloadPlaces([...VOLUMES, VOLUMES[1]]).map((p) => p.path);
    expect(paths.filter((p) => p === "/mnt/usb0")).toHaveLength(1);
    expect(paths).toContain("/mnt/ext1");
    expect(paths).not.toContain("/data");
    expect(paths).not.toContain("/system");
  });

  it("stops at its bounds and says so", async () => {
    // a folder that never ends, and one reply that does not move on
    tree["/mnt/usb0"] = () => ({ entries: [], more: true, next: 0 });
    let r = await findPayloads();
    expect(r.cut).toBe(true);
    expect(listed().filter((p) => p === "/mnt/usb0")).toHaveLength(MAX_PAGES);

    tree = { "/data/pldmgr/payloads": Array.from({ length: 500 }, (_, i) => dir(`p${i}`)) };
    call.mockClear();
    r = await findPayloads();
    expect(r.cut).toBe(true);
    expect(listed()).toHaveLength(MAX_FOLDERS);

    tree = { "/mnt/usb0": Array.from({ length: MAX_FILES + 1 }, (_, i) => file(`f${i}.elf`)) };
    r = await findPayloads();
    expect(r.cut).toBe(true);
    expect(r.files).toHaveLength(MAX_FILES);
  });

  it("names a folder it could not read and goes on; no helper fails the whole read", async () => {
    tree["/data/etaHEN/payloads"] = new ApiError(500, "fs_list_dir_opendir_errno_5");
    tree["/data/ps5_autoloader"] = new ApiError(500, "fs_list_dir_opendir_errno_20");
    tree["/mnt/usb0"] = [file("a.elf")];
    const r = await findPayloads();
    expect(r.unread).toEqual(["/data/etaHEN/payloads"]);
    expect(r.files).toHaveLength(1);
    tree["/mnt/usb0"] = new ApiError(0, "offline");
    await expect(findPayloads()).rejects.toMatchObject({ code: "offline" });
  });

  it("never loads anything", async () => {
    tree["/mnt/usb0"] = [file("a.elf")];
    await findPayloads();
    expect(new Set(call.mock.calls.map((c) => c[0]))).toEqual(new Set(["/api/volumes", "/api/fs/list"]));
  });
});

const A: PayloadFile = { path: "/mnt/usb0/a.elf", name: "a.elf", folder: "/mnt/usb0", drive: "/mnt/usb0", size: 2048, mtime: 1_790_000_000 };
const B: PayloadFile = { ...A, path: "/data/ps5_autoloader/a.elf", folder: "/data/ps5_autoloader", drive: "/data", mtime: null };
const scan = (over: Partial<PayloadScan> = {}): PayloadScan => ({ files: [B, A], volumes: VOLUMES, unread: [], cut: false, ...over });
const html = (over: Partial<PayloadsViewProps> = {}) =>
  renderToStaticMarkup(
    <PayloadsView
      scan={scan()}
      loading={false}
      loadError={null}
      message={null}
      ask={null}
      busy={false}
      askError={null}
      onRefresh={vi.fn()}
      onAsk={vi.fn()}
      onConfirm={vi.fn()}
      onDismiss={vi.fn()}
      {...over}
    />,
  ).replace(/&#x27;/g, "'");

describe("Payloads view", () => {
  it("is a view of System", () => {
    expect(systemViewOf({ view: "payloads" })).toBe("payloads");
  });

  it("shows the same file in two places, each with its drive and folder", () => {
    const out = html();
    expect(out.match(/data-payload=/g)).toHaveLength(2);
    expect(out).toContain(t("cw_home_vol_usb"));
    expect(out).toContain(t("cw_home_vol_internal"));
    expect(out).toContain(">/data/ps5_autoloader<");
    expect(out).toContain("2.00 KiB · ");
  });

  it("says when there is nothing, when it cannot read, and when the list is cut", () => {
    expect(html({ scan: scan({ files: [] }) })).toContain(t("cw_payloads_none"));
    expect(html({ scan: null, loading: true })).not.toContain(t("cw_payloads_none"));
    expect(html({ scan: null, loadError: "no answer" })).toMatch(/role="alert"[^>]*>no answer/);
    const out = html({ scan: scan({ unread: ["/mnt/usb1"], cut: true }) });
    expect(out).toContain(t("cw_payloads_unread", { path: "/mnt/usb1" }));
    expect(out).toContain(t("cw_payloads_cut"));
  });

  it("keeps the list and the Refresh button while it reads again", () => {
    const out = html({ loading: true });
    expect(out.match(/data-payload=/g)).toHaveLength(2);
    expect(out).not.toMatch(/data-action="payloads-refresh"[^>]*disabled/);
  });

  it("asks Files' question, with the file's place, and shows a refusal in it", () => {
    const out = html({ ask: A, askError: t("cw_payload_err_helper") });
    expect(out).toContain(t("cw_payload_body"));
    expect(out).toContain("/mnt/usb0/a.elf</p>");
    expect(out).toContain(t("cw_payload_err_helper"));
  });
});
