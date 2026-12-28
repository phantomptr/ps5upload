import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ConsoleShareError,
  listConsoleSharesInfo,
  saveConsoleShare,
  type ConsoleShare,
  type ConsoleShareProto,
} from "../../api/consoleShares";
import type { Connection } from "../../api/remote";
import type { Translator } from "../../state/lang";
import {
  ShareUserAgentField,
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
  switchShareProto,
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

  it("echoes a WebDAV server's saved User-Agent, trims it on save, and sends a blank to restore the default", () => {
    const protocols: ConsoleShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const saved = consoleShare({ proto: "webdav", host: "nas", port: 80, share: "", start_path: "", user_agent: " PS5Upload-Test/1.0 " });
    const f = formOfShare(saved);
    // the saved text is shown as it is kept, not silently rewritten while editing
    expect(f.userAgent).toBe(" PS5Upload-Test/1.0 ");
    expect(formProblem(f, protocols, tr)).toBeNull();
    const body = shareInput(f, protocols);
    expect("user_agent" in body).toBe(true);
    expect(body).toMatchObject({ proto: "webdav", user_agent: "PS5Upload-Test/1.0" });
    // an explicit blank (or only spaces) is still sent, and means "use the helper's default"
    for (const blank of ["", "   "]) {
      const cleared = shareInput({ ...f, userAgent: blank }, protocols);
      expect("user_agent" in cleared).toBe(true);
      expect(cleared.user_agent).toBe("");
    }
    // a helper that never returned the field: blank in the form, and saving still sends ""
    const old = formOfShare(consoleShare({ proto: "webdavs", host: "nas", port: 443, share: "", start_path: "" }));
    expect(old.userAgent).toBe("");
    expect(formProblem(old, protocols, tr)).toBeNull();
    expect(shareInput(old, protocols)).toMatchObject({ proto: "webdavs", user_agent: "" });
    // the second WebDAV kind is the same way
    expect(shareInput({ ...f, proto: "webdavs", userAgent: "\tMyAgent/2.0 " }, protocols)).toMatchObject({ proto: "webdavs", user_agent: "MyAgent/2.0" });
  });

  it("copies a PC WebDAV User-Agent, never a non-WebDAV one, and only WebDAV requests carry the field", () => {
    const dav = formOfConnection(pc({ protocol: "webdavs", port: 443, share: "", start_path: "", host_key: null, user_agent: "LivingRoom/2.0 (PC)" }));
    expect(dav.userAgent).toBe("LivingRoom/2.0 (PC)");
    expect(shareInput(dav, ["smb", "webdavs"]).user_agent).toBe("LivingRoom/2.0 (PC)");
    for (const protocol of ["smb", "ftp", "ftps", "sftp"] as const) {
      const f = formOfConnection(pc({ protocol, user_agent: "stale-from-pc" }));
      expect(f.userAgent).toBe("");
      // even a stale value left on the form object is never sent for another kind
      expect("user_agent" in shareInput(f)).toBe(false);
      expect("user_agent" in shareInput({ ...f, userAgent: "stale" })).toBe(false);
      expect(formOfShare(consoleShare({ proto: protocol, user_agent: "stale-from-console" })).userAgent).toBe("");
    }
    // an older helper is only ever sent SMB, so the field is not there either
    const legacy = shareInput({ ...emptyShareForm(), server: "nas", userAgent: "stale" }, null);
    expect("user_agent" in legacy).toBe(false);
  });

  it("drops the User-Agent when leaving WebDAV, keeps it between WebDAV kinds, and never resurrects it", () => {
    const dav = {
      ...formOfShare(consoleShare({ proto: "webdav", host: "nas", port: 80, share: "", start_path: "", user_agent: "Old/1.0" })),
      host_key: "SHA256:cert",
    };
    const https = switchShareProto(dav, "webdavs");
    expect(https).toMatchObject({ proto: "webdavs", userAgent: "Old/1.0", host_key: "" });
    const ftp = switchShareProto(https, "ftp");
    expect(ftp).toMatchObject({ proto: "ftp", userAgent: "", host_key: "" });
    expect("user_agent" in shareInput(ftp)).toBe(false);
    const back = switchShareProto(ftp, "webdav");
    expect(back).toMatchObject({ proto: "webdav", userAgent: "" });
    expect(shareInput(back).user_agent).toBe("");
    // switching away from WebDAV as an edit also clears it: the helper is told to restore its default
    const switchedBack = { ...back, userAgent: "typed-after-switch" };
    expect(switchShareProto(switchShareProto(switchedBack, "sftp"), "webdav").userAgent).toBe("");
  });

  it("refuses a WebDAV User-Agent that is not printable ASCII or is over 256 bytes, with a readable reason", () => {
    const protocols: ConsoleShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const withUa = (userAgent: string, proto: ConsoleShareProto = "webdav") => ({
      ...formOfShare(consoleShare({ proto, host: "nas", port: 80, share: "", start_path: "" })),
      userAgent,
    });
    for (const good of ["ps5upload", "PS5Upload-Test/1.0 (Linux; x86_64)", ` ${"a".repeat(256)} `, "~ ! #", "   "]) {
      expect(formProblem(withUa(good), protocols, tr)).toBeNull();
      expect(formProblem(withUa(good, "webdavs"), protocols, tr)).toBeNull();
    }
    for (const bad of ["Agent\r\nInjected: 1", "Agent\n1", "Agent\t1", "Agent\0", "Agent\u007f", "café/1.0", "助手/1.0", "Agënt"]) {
      const msg = formProblem(withUa(bad), protocols, tr);
      expect(msg).toContain("User-Agent");
      expect(msg).toContain("ASCII");
      expect(formProblem(withUa(bad, "webdavs"), protocols, tr)).toBe(msg);
    }
    for (const long of ["a".repeat(257), ` ${"a".repeat(257)} `, "a".repeat(300)]) {
      const msg = formProblem(withUa(long), protocols, tr);
      expect(msg).toContain("User-Agent");
      expect(msg).toContain("256");
    }
    // another kind never validates or sends it
    expect(formProblem({ ...withUa("bad\nvalue", "ftps"), server: "nas", port: "" }, protocols, tr)).toBeNull();
    expect(formProblem({ ...withUa("bad\nvalue", "smb"), server: "nas" }, protocols, tr)).toBeNull();
    // the helper's own refusal is worded the same way
    expect(shareErrorText(new ConsoleShareError("nope", "bad_user_agent"), tr)).toContain("ASCII");
    expect(shareErrorText(new ConsoleShareError("nope", "bad_user_agent"), tr, "webdavs")).toContain("User-Agent");
  });

  it("renders the User-Agent input only for WebDAV kinds, echoing the saved value with the shared wording", () => {
    const html = (proto: ConsoleShareProto, userAgent = "") =>
      renderToStaticMarkup(<ShareUserAgentField form={{ ...emptyShareForm(), proto, server: "nas", userAgent }} tr={tr} set={() => {}} />);
    for (const proto of ["smb", "ftp", "ftps", "sftp"] as const) {
      expect(html(proto, "stale")).toBe("");
    }
    for (const proto of ["webdav", "webdavs"] as const) {
      const out = html(proto, " PS5Upload-Test/1.0 ");
      expect(out).toContain('data-testid="cshares-user-agent"');
      expect(out).toContain('data-field="user_agent"');
      expect(out).toContain('placeholder="ps5upload"');
      expect(out).toContain('value=" PS5Upload-Test/1.0 "');
      expect(out).toContain("User-Agent (optional)");
      expect(out).toContain("Leave blank to use the default: ps5upload.");
    }
    expect(html("webdav")).toContain('value=""');
  });

  it("serialises a WebDAV User-Agent in the save request (blank included), omits it elsewhere, and reads it back", async () => {
    const share = (over: Record<string, unknown> = {}) => ({
      id: "3fa2c1d0",
      name: "NAS",
      proto: "webdav",
      host: "nas",
      port: 80,
      share: "",
      user: "",
      domain: "",
      start_path: "",
      base: "",
      from_root: false,
      host_key: "",
      has_password: true,
      ...over,
    });
    const protocols: ConsoleShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];
    const f = {
      ...formOfShare(consoleShare({ proto: "webdav", host: "nas", port: 80, share: "", start_path: "", user_agent: "old" })),
      userAgent: "  PS5Upload-Test/1.0  ",
    };
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true, share: share({ user_agent: "PS5Upload-Test/1.0" }) }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const sent = (call: number) => JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string) as Record<string, unknown>;
    const saved = await saveConsoleShare("192.168.1.5", shareInput(f, protocols));
    expect(saved.user_agent).toBe("PS5Upload-Test/1.0");
    expect(sent(0)).toMatchObject({ proto: "webdav", user_agent: "PS5Upload-Test/1.0" });
    await saveConsoleShare("192.168.1.5", shareInput({ ...f, userAgent: " " }, protocols));
    expect("user_agent" in sent(1)).toBe(true);
    expect(sent(1).user_agent).toBe("");
    await saveConsoleShare("192.168.1.5", shareInput({ ...f, proto: "ftps", userAgent: "stale" }, protocols));
    expect("user_agent" in sent(2)).toBe(false);
    // reading the list: WebDAV keeps the saved text, other kinds drop a stale one, older replies read as blank
    const listing = (shares: object[]) => new Response(JSON.stringify({ ok: true, protocols, shares }), { status: 200 });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(listing([share({ user_agent: " Agent/1.0 " }), share({ id: "aaaaaaaa", proto: "smb", port: 445, user_agent: "stale" })]))
        .mockResolvedValueOnce(listing([share()])),
    );
    const info = await listConsoleSharesInfo("192.168.1.5");
    expect(info?.shares[0].user_agent).toBe(" Agent/1.0 ");
    expect(info?.shares[1].user_agent).toBe("");
    const old = await listConsoleSharesInfo("192.168.1.5");
    expect(old?.shares[0].user_agent).toBe("");
  });
});
