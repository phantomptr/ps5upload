import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsoleShareError, listConsoleSharesInfo, saveConsoleShare, type ConsoleShare } from "../../api/consoleShares";
import type { Connection } from "../../api/remote";
import type { Translator } from "../../state/lang";
import {
  consoleProtoOf,
  emptyShareForm,
  formOfConnection,
  formOfShare,
  formProblem,
  isClearText,
  keyAskOf,
  keyAskWords,
  shareErrorText,
  shareInput,
} from "./ConsoleShares";

const tr = ((k: string, a?: unknown, b?: string) => (typeof a === "string" ? a : (b ?? k))) as Translator;

const consoleShare = (over: Partial<ConsoleShare> = {}): ConsoleShare => ({
  id: "3fa2c1d0",
  name: "NAS",
  proto: "smb",
  host: "192.168.1.10",
  port: 4450,
  share: "Games",
  user: "amy",
  domain: "",
  start_path: "PS5",
  base: "",
  from_root: false,
  host_key: "",
  has_password: true,
  ...over,
});

const pc = (over: Partial<Connection> = {}): Connection => ({
  id: "pc1",
  name: "Home NAS",
  protocol: "smb",
  host: "nas.local",
  port: 445,
  share: "Media",
  user: "bob",
  start_path: "/Games/PS5/",
  host_key: null,
  has_secret: true,
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Servers on the PS5", () => {
  it("edits a console share without resending its password unless one is typed", () => {
    const f = formOfShare(consoleShare());
    expect(f.server).toBe("192.168.1.10:4450");
    const input = shareInput(f);
    expect(input).toEqual({ id: "3fa2c1d0", name: "NAS", server: "192.168.1.10:4450", share: "Games", start_path: "PS5", user: "amy", domain: "" });
    expect("password" in input).toBe(false);
    expect(shareInput({ ...f, password: "pw" }).password).toBe("pw");
    // a new share always sends one (empty = guest)
    expect(shareInput({ ...emptyShareForm(), server: " nas ", share: "x" })).toMatchObject({ server: "nas", password: "" });
  });

  it("sends a kind only to a helper that lists them, and the FTP and WebDAV fields", () => {
    const f = formOfShare(consoleShare({ proto: "ftps", host: "nas", port: 990, share: "", from_root: true, host_key: "SHA256:old" }));
    expect(f).toMatchObject({ proto: "ftps", server: "nas", port: "990", from_root: true, host_key: "" });
    expect(shareInput(f, ["smb", "ftp", "ftps"])).toEqual({
      id: "3fa2c1d0",
      name: "NAS",
      proto: "ftps",
      server: "nas",
      port: 990,
      share: "",
      start_path: "PS5",
      user: "amy",
      domain: "",
      from_root: true,
    });
    const dav = formOfShare(consoleShare({ proto: "webdavs", host: "nas", port: 443, share: "", base: "/remote.php/dav/files/me", start_path: "" }));
    expect(dav).toMatchObject({ server: "https://nas/remote.php/dav/files/me", port: "" });
    // an SMB share on an older helper: no kind at all
    expect("proto" in shareInput(formOfShare(consoleShare()), null)).toBe(false);
  });

  it("copies a server saved on this computer as a new share, asking for the password again", () => {
    const f = formOfConnection(pc());
    expect(f).toMatchObject({ id: "", name: "Home NAS", proto: "smb", server: "nas.local", share: "Media", start_path: "Games/PS5", user: "bob", fromPc: true, password: "" });
  });

  it("copies an FTPS, WebDAV or SFTP server with its trusted key, never NFS", () => {
    const ftps = formOfConnection(pc({ protocol: "ftps", port: 2121, share: "", start_path: "/mnt/games", from_root: true, host_key: "SHA256:abc" }));
    expect(ftps).toMatchObject({ proto: "ftps", server: "nas.local", port: "2121", start_path: "mnt/games", from_root: true, host_key: "SHA256:abc" });
    expect(shareInput(ftps, ["smb", "ftps"])).toMatchObject({ proto: "ftps", port: 2121, host_key: "SHA256:abc", from_root: true, share: "" });
    const dav = formOfConnection(pc({ protocol: "webdavs", port: 443, share: "", start_path: "/dav/games", host_key: null }));
    expect(dav).toMatchObject({ proto: "webdavs", port: "", start_path: "dav/games", host_key: "" });
    const sftp = formOfConnection(pc({ protocol: "sftp", port: 2222, share: "", start_path: "/games", from_root: true, host_key: "SHA256:k" }));
    expect(sftp).toMatchObject({ proto: "sftp", server: "nas.local", port: "2222", from_root: true, host_key: "SHA256:k", ssh_key: "" });
    expect(shareInput({ ...sftp, ssh_key: "-----BEGIN OPENSSH PRIVATE KEY-----\nk" }, ["smb", "sftp"])).toMatchObject({ // gitleaks:allow (a made-up key)
      proto: "sftp",
      host_key: "SHA256:k",
      ssh_key: "-----BEGIN OPENSSH PRIVATE KEY-----\nk\n",
    });
    expect("ssh_key" in shareInput(sftp, ["smb", "sftp"])).toBe(false);
    expect(consoleProtoOf(pc({ protocol: "nfs" }))).toBeNull();
    expect(consoleProtoOf(pc({ protocol: "webdav" }))).toBe("webdav");
  });

  it("an older helper is asked for SMB only", () => {
    const ftp = formOfConnection(pc({ protocol: "ftp", port: 21, share: "" }));
    expect(formProblem(ftp, null, tr)).toBe("Update the helper on this PS5 to add FTP or WebDAV servers.");
    expect(formProblem(ftp, ["smb", "ftp"], tr)).toBeNull();
    expect(formProblem(formOfConnection(pc()), null, tr)).toBeNull();
    expect(formProblem({ ...ftp, port: "70000" }, ["ftp"], tr)).toContain("65535");
  });

  it("warns that FTP and http WebDAV send the password as plain text", () => {
    expect(isClearText("ftp")).toBe(true);
    expect(isClearText("webdav")).toBe(true);
    expect(isClearText("ftps")).toBe(false);
    expect(isClearText("webdavs")).toBe(false);
    expect(isClearText("smb")).toBe(false);
  });

  it("words the console's refusals", () => {
    expect(shareErrorText(new ConsoleShareError("x", "smb_auth"), tr)).toBe("The server refused that user name or password.");
    expect(shareErrorText(new ConsoleShareError("x", "shares_full"), tr)).toContain("16");
    expect(shareErrorText(new ConsoleShareError("x", "tls_failed"), tr)).toContain("TLS 1.2");
    expect(shareErrorText(new Error("boom"), tr)).toBe("boom");
    // an SFTP server has a key, not a certificate
    expect(shareErrorText(new ConsoleShareError("x", "host_key_changed"), tr, "sftp")).toBe(
      "The server's key changed. Choose Edit on this server to check it and trust the new one.",
    );
    expect(shareErrorText(new ConsoleShareError("x", "host_key_changed"), tr, "ftps")).toContain("certificate");
  });

  it("asks about an SFTP server's key, not a certificate", () => {
    const ssh = keyAskWords(true, "sftp", tr);
    expect(`${ssh.body} ${ssh.button}`).not.toMatch(/certificate/i);
    expect(ssh.button).toBe("Trust the new key");
    expect(keyAskWords(true, "ftps", tr).button).toBe("Trust the new certificate");
    expect(keyAskWords(false, "sftp", tr).body).not.toMatch(/certificate/i);
  });

  it("reads the protocols list, and none from an older helper", async () => {
    const reply = (body: object) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal("fetch", reply({ ok: true, shares: [{ id: "a1b2c3d4", name: "F", proto: "ftp", host: "nas", port: 21, share: "" }], protocols: ["smb", "ftp", "sftp", "nfs"] }));
    const info = await listConsoleSharesInfo("192.168.1.5");
    expect(info?.protocols).toEqual(["smb", "ftp", "sftp"]);
    expect(info?.shares[0]).toMatchObject({ proto: "ftp", base: "", from_root: false, host_key: "" });
    vi.stubGlobal("fetch", reply({ ok: true, shares: [{ id: "a1b2c3d4", name: "S", host: "nas", port: 445, share: "M" }] }));
    const old = await listConsoleSharesInfo("192.168.1.5");
    expect(old?.protocols).toBeNull();
    expect(old?.shares[0].proto).toBe("smb");
  });

  it("asks to trust a certificate (409), then saves again with that fingerprint", async () => {
    const asked = { error: "payload rejected", reason: "host_key_unknown", fingerprint: "SHA256:q1w2", subject: "nas.local", issuer: "nas.local", not_after: 1798000000 };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(asked), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, share: { id: "a1b2c3d4", name: "N", proto: "ftps", host: "nas", port: 21, share: "" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const form = { ...emptyShareForm(), proto: "ftps" as const, server: "nas", name: "N" };
    const err = await saveConsoleShare("192.168.1.5", shareInput(form, ["smb", "ftps"])).catch((e: unknown) => e);
    const ask = keyAskOf(err);
    expect(ask).toEqual({ fingerprint: "SHA256:q1w2", subject: "nas.local", issuer: "nas.local", not_after: 1798000000, changed: false });
    const saved = await saveConsoleShare("192.168.1.5", shareInput({ ...form, host_key: ask!.fingerprint }, ["smb", "ftps"]));
    expect(saved.proto).toBe("ftps");
    const second = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string) as Record<string, unknown>;
    expect(second).toMatchObject({ proto: "ftps", host_key: "SHA256:q1w2", server: "nas" });
    // a changed certificate is told apart
    expect(keyAskOf(new ConsoleShareError("x", "host_key_changed", { fingerprint: "SHA256:n", subject: "", issuer: "", not_after: 0 }))?.changed).toBe(true);
    expect(keyAskOf(new ConsoleShareError("x", "smb_auth"))).toBeNull();
  });
});
