import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return { ...real, call: vi.fn() };
});

import { ApiError, call } from "../api";
import type { Volume } from "../home/Home";
import { t } from "../strings";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { ActionsSheet } from "./ActionsSheet";
import { DriveList } from "./DriveList";
import { busyText, filesErrorText, FilesView, type FilesViewProps } from "./Files";
import { PathBar } from "./PathBar";
import { PathPicker } from "./PathPicker";
import { fieldsOf, fieldsProblem, HostKeyPanel, keyFileProblem, saveBody, ShareDialog, shareErrorText, submitShare } from "./ShareDialog";
import type { ShareProto, SmbShare } from "./smb";
import type { DirState, Entry } from "./useDir";

const mockCall = vi.mocked(call);
const ID = "0a1b2c3d";
const CJK = "完蛋！我被美女包围了！";

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    const el = n as ReactElement<Record<string, unknown>>;
    out.push(el);
    walk(el.props.children as ReactNode);
  };
  walk(node);
  return out;
}

const entry = (name: string, kind: Entry["kind"] = "file", size = 10): Entry => ({ name, kind, size, mtime: 0 });
const dir = (entries: Entry[]): DirState => ({ entries, more: false, loading: false, loaded: true, error: null });
const vol = (path: string): Volume => ({
  path,
  mount_from: "/dev/x",
  fs_type: "ufs",
  total_bytes: 1000,
  free_bytes: 400,
  writable: true,
});
const share = (over: Partial<SmbShare> = {}): SmbShare => ({
  id: ID,
  name: "NAS",
  host: "192.168.1.10",
  port: 445,
  share: "Media",
  user: "bob",
  domain: "",
  start_path: "",
  has_password: true,
  path: `smb://${ID}/`,
  ...over,
});

function props(over: Partial<FilesViewProps> = {}): FilesViewProps {
  return {
    path: `smb://${ID}/${CJK}`,
    volumes: [vol("/data")],
    volumesError: false,
    dir: dir([entry("big.bin", "file", 1 << 30), entry("中文", "dir")]),
    selecting: false,
    selected: [],
    ask: null,
    busy: null,
    message: null,
    tasks: [],
    shares: [share()],
    onShareSaved: vi.fn(),
    onShareRemove: vi.fn(),
    onOpen: vi.fn(),
    onUp: vi.fn(),
    onEntry: vi.fn(),
    onLoadMore: vi.fn(),
    onToggleSelecting: vi.fn(),
    onToggleItem: vi.fn(),
    onAsk: vi.fn(),
    onDismiss: vi.fn(),
    onConfirmDelete: vi.fn(),
    onConfirmFixPerm: vi.fn(),
    onRename: vi.fn(),
    onMkdir: vi.fn(),
    onPicked: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  mockCall.mockReset();
  mockCall.mockResolvedValue({} as never);
});

describe("network shares in Files", () => {
  it("the drive list shows saved shares with their address, and Add", () => {
    const html = renderToStaticMarkup(
      <DriveList volumes={[vol("/data")]} error={false} onOpen={vi.fn()} shares={[share(), share({ id: "11111111", name: CJK, user: "" })]} onShareActions={vi.fn()} onAddShare={vi.fn()} />,
    );
    expect(html).toContain(t("cw_files_smb_title"));
    expect(html).toContain("192.168.1.10/Media");
    expect(html).toContain(CJK);
    expect(html).toContain(t("cw_files_smb_guest")); // the second one signs in as a guest
    expect(html).toContain('data-action="smb-add"');
    expect(html.split("data-share-open=").length - 1).toBe(2);
    // No shares yet: the hint and Add; no section at all for a helper without them.
    expect(renderToStaticMarkup(<DriveList volumes={[]} error={false} onOpen={vi.fn()} shares={[]} onAddShare={vi.fn()} />)).toContain(
      t("cw_files_smb_none"),
    );
    expect(renderToStaticMarkup(<DriveList volumes={[]} error={false} onOpen={vi.fn()} shares={null} />)).not.toContain(
      t("cw_files_smb_title"),
    );
  });

  it("a share's menu opens, edits or asks before removing it", () => {
    const p = props({ path: null, ask: { kind: "share", id: ID } });
    const sheet = elements(FilesView(p)).find((e) => e.type === ActionsSheet)!;
    expect(sheet.props.actions).toEqual(["open", "shareedit", "shareremove"]);
    (sheet.props.onChoose as (a: string) => void)("open");
    expect(p.onOpen).toHaveBeenCalledWith(`smb://${ID}/`);
    (sheet.props.onChoose as (a: string) => void)("shareremove");
    expect(p.onAsk).toHaveBeenCalledWith({ kind: "shareremove", id: ID });

    const r = props({ path: null, ask: { kind: "shareremove", id: ID } });
    const d = elements(FilesView(r)).find((e) => e.type === ConfirmDialog)!;
    expect(d.props.title).toBe(t("cw_files_smb_remove_title", { name: "NAS" }));
    expect(d.props.danger).toBe(true);
    (d.props.onConfirm as () => void)();
    expect(r.onShareRemove).toHaveBeenCalledWith(ID);
    expect(mockCall).not.toHaveBeenCalled();

    const e = props({ path: null, ask: { kind: "shareedit", id: ID } });
    const dlg = elements(FilesView(e)).find((x) => x.type === ShareDialog)!;
    expect((dlg.props.share as SmbShare).id).toBe(ID);
    const add = props({ path: null, ask: { kind: "shareedit", id: null } });
    expect(elements(FilesView(add)).find((x) => x.type === ShareDialog)!.props.share).toBeNull();
  });

  it("a share folder offers only listing tools, New folder and Copy", () => {
    const p = props();
    const html = renderToStaticMarkup(<FilesView {...p} />);
    expect(html).toContain('data-action="mkdir"');
    expect(html).toContain('data-action="select"');
    expect(html).not.toContain('data-action="newfile"');
    expect(html).not.toContain('data-action="pin"');
    expect(html).not.toContain('data-action="search"');
    expect(html).not.toContain('data-action="usage"');
    expect(html).not.toContain('data-action="goto"');
    // the path bar names the share, then the (non-ASCII) folder
    const bar = elements(FilesView(p)).find((e) => e.type === PathBar)!;
    expect(bar.props.shares).toEqual([share()]);
    expect(renderToStaticMarkup(<PathBar path={p.path!} volumes={[]} shares={[share()]} onOpen={vi.fn()} onUp={vi.fn()} />)).toContain(
      CJK,
    );

    const sheet = elements(FilesView(props({ ask: { kind: "sheet", names: ["big.bin"] } }))).find((e) => e.type === ActionsSheet)!;
    expect(sheet.props.actions).toEqual(["clipcopy", "copy", "queue"]);
    // Copy to… picks a console folder: the picker starts at the console's drives.
    const pick = elements(FilesView(props({ ask: { kind: "pick", op: "copy", names: ["big.bin"] } }))).find((e) => e.type === PathPicker)!;
    expect(pick.props.start).toBeNull();
  });

  it("Copy to… and Move to… from a console folder offer the saved shares after the drives (#953)", () => {
    for (const op of ["copy", "move"] as const) {
      const pick = elements(FilesView(props({ path: "/data", ask: { kind: "pick", op, names: ["a.txt"] } }))).find((e) => e.type === PathPicker)!;
      expect(pick.props.shares).toEqual([share()]);
      const html = renderToStaticMarkup(<PathPicker {...(pick.props as Parameters<typeof PathPicker>[0])} start={null} />);
      expect(html).toContain(`data-pick="/data"`);
      expect(html).toContain(`data-pick="${ID}"`);
      expect(html.indexOf(`data-pick="/data"`)).toBeLessThan(html.indexOf(`data-pick="${ID}"`));
    }
    // From a share, Copy to… stays on the console (share to share is not offered).
    const fromShare = elements(FilesView(props({ ask: { kind: "pick", op: "copy", names: ["big.bin"] } }))).find((e) => e.type === PathPicker)!;
    expect(fromShare.props.shares).toBeUndefined();
  });

  it("a copy's line shows its bytes, and Stop shows for one item when it cancels", () => {
    const busy = { op: "copy" as const, at: 1, total: 1, stopping: false, cancels: true, bytesDone: 512 << 20, bytesTotal: 1 << 30 };
    expect(busyText(busy)).toContain(t("cw_home_percent", { n: 50 }));
    const html = renderToStaticMarkup(<FilesView {...props({ busy, onStopBatch: vi.fn() })} />);
    expect(html).toContain('data-action="stop-batch"');
    // Stop asked: it says the copy is being cancelled, not "after this item"
    expect(busyText({ ...busy, stopping: true })).toBe(t("cw_files_smb_stopping"));
    // a batch of one item that cannot cancel it has nothing for Stop to do
    expect(renderToStaticMarkup(<FilesView {...props({ path: "/data", busy: { ...busy, cancels: undefined }, onStopBatch: vi.fn() })} />)).not.toContain(
      'data-action="stop-batch"',
    );
  });

  it("SMB failures read as what happened", () => {
    expect(filesErrorText(new ApiError(403, "smb_auth"))).toBe(t("cw_files_smb_err_auth"));
    expect(filesErrorText(new ApiError(502, "smb_disconnected"))).toBe(t("cw_files_smb_err_disconnected"));
    expect(filesErrorText(new ApiError(403, "access_denied"))).toBe(t("cw_files_err_denied"));
  });
});

describe("the share dialog", () => {
  it("starts empty for a new share and from the saved one (never its password) when editing", () => {
    expect(fieldsOf(null)).toEqual({
      proto: "smb",
      server: "",
      port: "",
      share: "",
      user: "",
      password: "",
      domain: "",
      folder: "",
      fromRoot: false,
      name: "",
      sshKey: "",
      dropKey: false,
      userAgent: "",
    });
    expect(fieldsOf(share({ port: 4450, start_path: "游戏" }))).toEqual({
      proto: "smb",
      server: "192.168.1.10:4450",
      port: "",
      share: "Media",
      user: "bob",
      password: "",
      domain: "",
      folder: "游戏",
      fromRoot: false,
      name: "NAS",
      sshKey: "",
      dropKey: false,
      userAgent: "",
    });
    expect(fieldsOf(share({ host: "fe80::1", port: 4450 })).server).toBe("[fe80::1]:4450");
  });

  it("needs a server and a share (a share in the server text counts)", () => {
    const f = fieldsOf(null);
    expect(fieldsProblem(f)).toBe(t("cw_files_smb_need_server"));
    expect(fieldsProblem({ ...f, server: "nas" })).toBe(t("cw_files_smb_need_share"));
    expect(fieldsProblem({ ...f, server: "nas", share: "Media" })).toBeNull();
    expect(fieldsProblem({ ...f, server: "smb://nas/Media" })).toBeNull();
    expect(fieldsProblem({ ...f, server: "\\\\nas\\Media" })).toBeNull();
  });

  it("explains a refused sign-in and an unknown failure", () => {
    expect(shareErrorText(new ApiError(403, "smb_auth"))).toBe(t("cw_files_smb_err_auth"));
    expect(shareErrorText(new ApiError(404, "smb_no_share"))).toBe(t("cw_files_smb_err_no_share"));
    expect(typeof shareErrorText(new Error("boom"))).toBe("string");
  });

  it("renders its fields, with the saved password left out", () => {
    const html = renderToStaticMarkup(<ShareDialog share={share()} onSaved={vi.fn()} onCancel={vi.fn()} />);
    for (const k of ["server", "share", "user", "password", "domain", "folder", "name"]) expect(html).toContain(`data-field="${k}"`);
    expect(html).toContain('type="password"');
    expect(html).toContain(t("cw_files_smb_password_kept"));
    expect(html).toContain('value="192.168.1.10"');
  });

  it("an FTP or WebDAV server fills its own fields when edited", () => {
    const ftp = fieldsOf(share({ proto: "ftps", share: "", port: 990, start_path: "games", from_root: true }));
    expect(ftp).toMatchObject({ proto: "ftps", server: "192.168.1.10", port: "990", share: "", folder: "games", fromRoot: true });
    const dav = fieldsOf(share({ proto: "webdavs", share: "", host: "nas", port: 443, base: "/remote.php/dav/files/me" }));
    expect(dav).toMatchObject({ proto: "webdavs", server: "https://nas/remote.php/dav/files/me", port: "" });
    expect(fieldsOf(share({ proto: "webdav", share: "", host: "fe80::1", port: 8080, base: "" }))).toMatchObject({
      server: "http://[fe80::1]",
      port: "8080",
    });
  });

  it("a kind the helper can't save, a missing share, or a bad port stops Save", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs"];
    const f = fieldsOf(null);
    expect(fieldsProblem({ ...f, proto: "ftp", server: "nas" }, all)).toBeNull();
    expect(fieldsProblem({ ...f, proto: "ftp", server: "nas", port: "99999" }, all)).toBe(t("cw_files_net_bad_port"));
    expect(fieldsProblem({ ...f, proto: "webdavs", server: "https://nas/dav", port: "5006" }, all)).toBeNull();
    // An older helper (no protocols): SMB only, also for an ftp:// address pasted into SMB's form.
    expect(fieldsProblem({ ...f, proto: "ftp", server: "nas" }, null)).toBe(t("cw_files_net_old_helper"));
    expect(fieldsProblem({ ...f, server: "ftp://nas/games" }, null)).toBe(t("cw_files_net_old_helper"));
    expect(fieldsProblem({ ...f, server: "nas", share: "Media" }, null)).toBeNull();
  });

  it("Save sends the kind's fields, and never a kind to an older helper", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs"];
    const f = { ...fieldsOf(null), proto: "ftps" as const, server: "ftp://nas/games", port: "990", user: "amy", password: "pw", fromRoot: true, domain: "X" };
    expect(saveBody(f, null, all)).toEqual({
      name: "",
      proto: "ftps",
      server: "ftps://nas/games",
      port: 990,
      share: "",
      user: "amy",
      password: "pw",
      domain: "",
      start_path: "",
      from_root: true,
    });
    const dav = saveBody({ ...fieldsOf(null), proto: "webdav", server: "http://nas:5005/dav" }, null, all);
    expect(dav).toMatchObject({ proto: "webdav", server: "http://nas:5005/dav", share: "" });
    expect("from_root" in dav || "port" in dav).toBe(false);
    // editing keeps the saved password (left out) and the saved certificate (no host_key)
    const edit = saveBody(fieldsOf(share({ proto: "ftps", share: "", host_key: "SHA256:old" })), share({ proto: "ftps" }), all);
    expect("password" in edit || "host_key" in edit).toBe(false);
    expect(edit.id).toBe(ID);
    const old = saveBody({ ...fieldsOf(null), server: "nas", share: "Media" }, null, null);
    expect("proto" in old).toBe(false);
  });

  it("a new certificate is asked about, then trusted: the same body again with its fingerprint", async () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs"];
    const body = saveBody({ ...fieldsOf(null), proto: "ftps", server: "nas", user: "amy", password: "pw" }, null, all);
    mockCall.mockRejectedValueOnce(
      new ApiError(409, "host_key_unknown", {
        error: "host_key_unknown",
        fingerprint: "SHA256:q1w2",
        subject: "nas.local",
        issuer: "nas.local",
        not_after: 1798000000,
      }),
    );
    const first = await submitShare(body);
    expect(first).toEqual({ ask: { kind: "unknown", fingerprint: "SHA256:q1w2", subject: "nas.local", issuer: "nas.local", notAfter: 1798000000 } });
    const saved = share({ proto: "ftps", host_key: "SHA256:q1w2" });
    mockCall.mockResolvedValueOnce({ share: saved, dialect: "" });
    const second = await submitShare({ ...body, host_key: "SHA256:q1w2" });
    expect(second).toEqual({ saved });
    expect(mockCall).toHaveBeenLastCalledWith("/api/smb/save", { ...body, host_key: "SHA256:q1w2" });
    // another failure is a line of text
    mockCall.mockRejectedValueOnce(new ApiError(403, "smb_auth"));
    expect(await submitShare(body)).toEqual({ error: t("cw_files_smb_err_auth") });
  });

  it("SFTP: a user and a key or password, the key sent once, kept or forgotten when editing", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const f = { ...fieldsOf(null), proto: "sftp" as const, server: "sftp://nas:2222", fromRoot: true };
    expect(fieldsProblem(f, all)).toBe(t("cw_files_net_sftp_need_user"));
    expect(fieldsProblem({ ...f, user: "amy", sshKey: "not a key" }, all)).toBe(t("cw_files_net_err_key_format"));
    expect(fieldsProblem({ ...f, user: "amy", sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc" }, all)).toBeNull(); // gitleaks:allow (a made-up key)
    // an older helper that lists no sftp is told to update
    expect(fieldsProblem({ ...f, user: "amy" }, ["smb", "ftp"])).toBe(t("cw_files_net_old_helper"));
    const body = saveBody({ ...f, user: "amy", sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----" }, null, all);
    expect(body).toMatchObject({ proto: "sftp", server: "sftp://nas:2222", user: "amy", from_root: true });
    expect(body.ssh_key).toBe("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n");
    // editing a server with a saved key: nothing sent keeps it, the switch forgets it
    const saved = share({ proto: "sftp", share: "", host: "nas", port: 2222, has_key: true, has_password: false });
    const edit = fieldsOf(saved);
    expect(edit).toMatchObject({ proto: "sftp", server: "nas", port: "2222", sshKey: "" });
    const kept = saveBody(edit, saved, all);
    expect("ssh_key" in kept || "drop_key" in kept).toBe(false);
    expect(saveBody({ ...edit, dropKey: true }, saved, all).drop_key).toBe(true);
  });

  it("SFTP: the server's key is asked about in its own words, and key problems read plainly", () => {
    const ask = { kind: "unknown" as const, fingerprint: "SHA256:q1w2", subject: "", issuer: "", notAfter: 0 };
    const html = renderToStaticMarkup(<HostKeyPanel ask={ask} old="" busy={false} onTrust={vi.fn()} onCancel={vi.fn()} ssh />);
    expect(html).toContain(t("cw_files_net_ssh_key_unknown_title").replace("'", "&#x27;"));
    expect(html).not.toContain('data-key-row="subject"');
    const changed = renderToStaticMarkup(
      <HostKeyPanel ask={{ ...ask, kind: "changed" }} old="SHA256:old" busy={false} onTrust={vi.fn()} onCancel={vi.fn()} ssh />,
    );
    expect(changed).toContain(t("cw_files_net_ssh_key_changed_title").replace("'", "&#x27;"));
    expect(changed).toContain(t("cw_files_net_ssh_trust_new"));
    expect(shareErrorText(new ApiError(403, "smb_auth", { error: "smb_auth", detail: "key_passphrase" }))).toBe(
      t("cw_files_net_err_key_passphrase"),
    );
    expect(shareErrorText(new ApiError(403, "smb_auth", { error: "smb_auth", detail: "key_type" }))).toBe(t("cw_files_net_err_key_format"));
    expect(shareErrorText(new ApiError(400, "bad_key"))).toBe(t("cw_files_net_err_key_format"));
    // a refused password stays a refused password
    expect(shareErrorText(new ApiError(403, "smb_auth", { error: "smb_auth" }))).toBe(t("cw_files_smb_err_auth"));
  });

  it("SFTP's dialog has the key box and the top-folder switch", () => {
    const html = renderToStaticMarkup(
      <ShareDialog share={share({ proto: "sftp", share: "", host: "nas", port: 22, has_key: true })} protocols={["smb", "sftp"]} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(html).toContain('data-field="ssh_key"');
    expect(html).toContain('data-field="drop_key"');
    expect(html).toContain('data-field="from_root"');
    expect(html).toContain(t("cw_files_net_ssh_key_saved"));
  });

  it("shows the certificate: fingerprint, who it is for, who issued it, until when; a changed one shows both", () => {
    const ask = { kind: "unknown" as const, fingerprint: "SHA256:q1w2", subject: "nas.local", issuer: "Home CA", notAfter: 1798000000 };
    const html = renderToStaticMarkup(<HostKeyPanel ask={ask} old="" busy={false} onTrust={vi.fn()} onCancel={vi.fn()} />);
    expect(html).toContain("SHA256:q1w2");
    expect(html).toContain("nas.local");
    expect(html).toContain("Home CA");
    expect(html).toContain('data-key-row="expires"');
    expect(html).toContain(t("cw_files_net_trust"));
    expect(html).not.toContain('data-key-row="old"');
    const changed = renderToStaticMarkup(
      <HostKeyPanel ask={{ ...ask, kind: "changed", fingerprint: "SHA256:new" }} old="SHA256:old" busy={false} onTrust={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(changed).toContain('data-hostkey="changed"');
    expect(changed).toContain("SHA256:old");
    expect(changed).toContain("SHA256:new");
    expect(changed).toContain(t("cw_files_net_trust_new"));
  });

  it("offers each kind the helper can save, and warns about plain-text passwords", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs"];
    const html = renderToStaticMarkup(<ShareDialog share={null} protocols={all} onSaved={vi.fn()} onCancel={vi.fn()} />);
    for (const p of all) expect(html).toMatch(new RegExp(`<button[^>]*data-proto="${p}"(?![^>]*disabled)`));
    expect(html).not.toContain(t("cw_files_net_old_helper"));
    // SMB: the share and Find; no plain-text warning
    expect(html).toContain('data-field="share"');
    expect(html).not.toContain("data-clear-text");
    const ftp = renderToStaticMarkup(
      <ShareDialog share={share({ proto: "ftp", share: "", port: 21 })} protocols={all} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(ftp).toContain('data-field="port"');
    expect(ftp).toContain('data-field="from_root"');
    expect(ftp).not.toContain('data-field="share"');
    expect(ftp).toContain(t("cw_files_net_clear_text"));
    const ftps = renderToStaticMarkup(
      <ShareDialog share={share({ proto: "ftps", share: "", port: 21 })} protocols={all} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(ftps).not.toContain("data-clear-text");
    const dav = renderToStaticMarkup(
      <ShareDialog share={share({ proto: "webdav", share: "", port: 80 })} protocols={all} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(dav).toContain(t("cw_files_net_clear_text"));
    expect(dav).not.toContain('data-field="from_root"');
  });

  it("an older helper offers SMB only and says why", () => {
    const html = renderToStaticMarkup(<ShareDialog share={null} protocols={null} onSaved={vi.fn()} onCancel={vi.fn()} />);
    expect(html).toContain(t("cw_files_net_old_helper"));
    expect(html).toMatch(/<button[^>]*data-proto="smb"(?![^>]*disabled)/);
    for (const p of ["ftp", "ftps", "webdav", "webdavs"]) expect(html).toMatch(new RegExp(`<button[^>]*disabled[^>]*data-proto="${p}"|<button[^>]*data-proto="${p}"[^>]*disabled`));
  });

  it("names a changed certificate when browsing, pointing to Edit", () => {
    expect(filesErrorText(new ApiError(409, "host_key_changed"))).toBe(t("cw_files_net_err_key_changed"));
  });

  it("says when a picked key file is too large to be a key, instead of picking nothing", () => {
    expect(keyFileProblem(400)).toBeNull();
    expect(keyFileProblem(8000)).toBeNull();
    expect(keyFileProblem(8001)).toBe(t("cw_files_net_err_key_format"));
  });

  it("WebDAV: Save trims the User-Agent and always sends it (an explicit empty string clears it back to the default)", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const f = { ...fieldsOf(null), proto: "webdav" as const, server: "http://nas/dav" };
    expect(f.userAgent).toBe("");
    expect(saveBody({ ...f, userAgent: "  PS5Upload-Test/1.0  " }, null, all)).toMatchObject({ proto: "webdav", user_agent: "PS5Upload-Test/1.0" });
    for (const proto of ["webdav", "webdavs"] as const) {
      for (const blank of ["", "   ", "\t \t"]) {
        const body = saveBody({ ...f, proto, server: "https://nas/dav", userAgent: blank }, null, all);
        expect("user_agent" in body).toBe(true);
        expect(body.user_agent).toBe("");
      }
    }
  });

  it("WebDAV: editing echoes the saved User-Agent; old helpers read as blank; another kind never keeps one", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const saved = share({ proto: "webdavs", share: "", host: "nas", port: 443, base: "/dav", user_agent: " MyAgent/2.0 " });
    const edit = fieldsOf(saved);
    expect(edit.userAgent).toBe(" MyAgent/2.0 ");
    expect(saveBody(edit, saved, all)).toMatchObject({ id: ID, proto: "webdavs", user_agent: "MyAgent/2.0" });
    // an older helper that does not return the field: blank, and a save still sends "" (the default)
    const old = fieldsOf(share({ proto: "webdav", share: "", host: "nas", port: 80 }));
    expect(old.userAgent).toBe("");
    const cleared = saveBody(old, null, all);
    expect("user_agent" in cleared).toBe(true);
    expect(cleared.user_agent).toBe("");
    // other kinds: blank on edit, and never sent even if a stale value sits on the form or the saved share
    for (const proto of ["smb", "ftp", "ftps", "sftp"] as const) {
      const stale = share({ proto, share: proto === "smb" ? "Media" : "", host: "nas", port: 0, user_agent: "stale/1.0" });
      expect(fieldsOf(stale).userAgent).toBe("");
      const f = { ...edit, proto, server: "nas", share: proto === "smb" ? "Media" : "", user: "amy", userAgent: "stale/1.0" };
      expect("user_agent" in saveBody(f, null, all)).toBe(false);
      expect("user_agent" in saveBody(fieldsOf(stale), stale, all)).toBe(false);
    }
  });

  it("WebDAV: a User-Agent that is not printable ASCII or is over 256 bytes stops Save; other kinds ignore it", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const dav = { ...fieldsOf(null), proto: "webdav" as const, server: "http://nas/dav" };
    const davs = { ...dav, proto: "webdavs" as const, server: "https://nas/dav" };
    for (const good of ["ps5upload", "PS5Upload-Test/1.0 (Linux; x86_64)", ` ${"a".repeat(256)} `, "~ ! #"]) {
      expect(fieldsProblem({ ...dav, userAgent: good }, all)).toBeNull();
      expect(fieldsProblem({ ...davs, userAgent: good }, all)).toBeNull();
    }
    for (const bad of ["Agent\r\nInjected: 1", "Agent\n1", "Agent\t1", "Agent\0", "Agent\u007f", "caf\u00e9/1.0", "\u52a9\u624b/1.0"]) {
      const msg = fieldsProblem({ ...dav, userAgent: bad }, all);
      expect(msg).toBe(t("cw_files_net_err_bad_user_agent"));
      expect(msg).toContain("User-Agent");
      expect(msg).toContain("ASCII");
      expect(fieldsProblem({ ...davs, userAgent: bad }, all)).toBe(msg);
    }
    for (const long of ["a".repeat(257), ` ${"a".repeat(257)} `]) {
      const msg = fieldsProblem({ ...dav, userAgent: long }, all);
      expect(msg).toContain("User-Agent");
      expect(msg).toContain("256");
    }
    // another kind ignores a stale value
    expect(fieldsProblem({ ...dav, proto: "ftp" as const, server: "nas", userAgent: "bad\nvalue" }, all)).toBeNull();
    expect(fieldsProblem({ ...davs, proto: "sftp" as const, server: "sftp://nas:22", user: "amy", userAgent: "bad\nvalue" }, all)).toBeNull();
    expect(shareErrorText(new ApiError(400, "bad_user_agent"))).toBe(t("cw_files_net_err_bad_user_agent"));
  });

  it("WebDAV's dialog shows the User-Agent box (echoing the saved value); no other kind does", () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const render = (s: SmbShare) => renderToStaticMarkup(<ShareDialog share={s} protocols={all} onSaved={vi.fn()} onCancel={vi.fn()} />);
    const uaInput = (html: string) => (html.match(/<input[^>]*data-field="user_agent"[^>]*>/) ?? [""])[0];
    const label = t("cw_files_net_user_agent");
    const hint = t("cw_files_net_user_agent_hint");
    for (const proto of ["smb", "ftp", "ftps", "sftp"] as const) {
      const html = render(share({ proto, share: proto === "smb" ? "Media" : "", host: "nas", port: proto === "sftp" ? 22 : 0, user_agent: "stale/1.0" }));
      expect(html).not.toContain('data-field="user_agent"');
      expect(html).not.toContain(label);
      expect(html).not.toContain(hint);
      expect(html).not.toContain("stale/1.0");
    }
    const old = render(share({ proto: "webdav", share: "", host: "nas", port: 80 }));
    expect(uaInput(old)).toContain('value=""');
    expect(uaInput(old)).toContain('placeholder="ps5upload"');
    expect(old).toContain(label);
    expect(old).toContain(hint);
    const saved = render(share({ proto: "webdavs", share: "", host: "nas", port: 443, base: "/dav", user_agent: "PS5Upload-Test/1.0 (PS5)" }));
    expect(uaInput(saved)).toContain('value="PS5Upload-Test/1.0 (PS5)"');
    expect(saved).toContain(label);
    expect(saved).toContain(hint);
    expect(saved).toContain(t("cw_files_net_user_agent_placeholder"));
  });

  it("WebDAV: trusting a new certificate retries the save with the trimmed User-Agent still on it", async () => {
    const all: ShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const savedShare = share({ proto: "webdavs", share: "", host: "nas", port: 443, base: "/dav", user_agent: " MyAgent/2.0 " });
    const body = saveBody(fieldsOf(savedShare), savedShare, all);
    expect(body.user_agent).toBe("MyAgent/2.0");
    mockCall.mockRejectedValueOnce(
      new ApiError(409, "host_key_unknown", { error: "host_key_unknown", fingerprint: "SHA256:q1w2", subject: "nas.local", issuer: "NAS CA", not_after: 1798000000 }),
    );
    const first = await submitShare(body);
    expect(first).toMatchObject({ ask: { kind: "unknown", fingerprint: "SHA256:q1w2" } });
    mockCall.mockResolvedValueOnce({ share: savedShare, dialect: "" });
    const second = await submitShare({ ...body, host_key: "SHA256:q1w2" });
    expect(second).toEqual({ saved: savedShare });
    expect(mockCall).toHaveBeenLastCalledWith("/api/smb/save", { ...body, host_key: "SHA256:q1w2", user_agent: "MyAgent/2.0" });
  });
});
