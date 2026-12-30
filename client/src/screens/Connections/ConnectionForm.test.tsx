import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));

import {
  ConnectionFormView,
  emptyForm,
  formOf,
  switchProtocol,
  tidySmbAddress,
  toRequest,
  tidyAddress,
  formForPlace,
  type ConnectionFormProps,
  type FormValue,
} from "./ConnectionForm";
import type { Connection } from "../../api/remote";
import { placeById, placeOf, PLACES } from "../../lib/places";

const noop = () => {};

function html(value: Partial<FormValue>, p: Partial<ConnectionFormProps> = {}) {
  return renderToStaticMarkup(
    <ConnectionFormView
      value={{ ...emptyForm(), name: "NAS", host: "10.0.0.5", share: "games", ...value }}
      onChange={noop}
      shares={[]}
      testResult={null}
      busy={false}
      hasSavedSecret={false}
      onConnect={noop}
      onSave={noop}
      onCancel={noop}
      onAcceptHostKey={noop}
      onPickKeyFile={noop}
      onListShares={noop}
      {...p}
    />,
  );
}

/** Whether the <button> labelled `label` carries the disabled attribute. */
function disabledButton(out: string, label: string): boolean {
  const re = new RegExp(`<button[^>]*>(?:(?!</button>).)*${label}(?:(?!</button>).)*</button>`, "s");
  const tag = out.match(re)?.[0] ?? "";
  expect(tag, `no ${label} button`).not.toBe("");
  return /<button[^>]*\sdisabled=""/.test(tag);
}

describe("connection form", () => {
  it("browses the whole server for a new SFTP/FTP connection, and sends it only for those", () => {
    const sftp = { ...emptyForm(), protocol: "sftp" as const, port: 22, name: "n", host: "h", startPath: " /mnt/games " };
    expect(toRequest(sftp).connection).toMatchObject({ from_root: true, start_path: "/mnt/games" });
    expect(toRequest({ ...sftp, protocol: "ftp" }).connection.from_root).toBe(true);
    expect(toRequest({ ...sftp, fromRoot: false }).connection.from_root).toBe(false);
    expect(toRequest({ ...sftp, protocol: "smb" }).connection.from_root).toBe(false);
    expect(toRequest({ ...sftp, protocol: "webdav" }).connection.from_root).toBe(false);
    // Under More options, which open by themselves when something in there is not as usual.
    expect(html({ place: "sftp", protocol: "sftp", port: 22 })).not.toContain("Browse the whole server");
    expect(html({ place: "sftp", protocol: "sftp", port: 22, fromRoot: false })).toContain("Browse the whole server");
    expect(html({ protocol: "smb", port: 4450 })).not.toContain("Browse the whole server");
  });

  it("warns that saved links need adding again when an old connection switches", () => {
    const relink = "add them again after this change";
    expect(html({ protocol: "sftp", port: 22, fromRoot: true }, { savedFromRoot: false })).toContain(relink);
    expect(html({ protocol: "sftp", port: 22, fromRoot: false }, { savedFromRoot: false })).not.toContain(relink);
    expect(html({ protocol: "sftp", port: 22, fromRoot: true }, { savedFromRoot: true })).not.toContain(relink);
    expect(html({ protocol: "sftp", port: 22, fromRoot: true }, { savedFromRoot: null })).not.toContain(relink);
  });

  it("keeps a custom port when switching protocol", () => {
    const smb = { ...emptyForm(), protocol: "smb" as const, port: 445 };
    expect(switchProtocol(smb, "ftp").port).toBe(21);
    expect(switchProtocol(smb, "sftp").port).toBe(22);
    expect(switchProtocol({ ...smb, port: 4450 }, "ftp").port).toBe(4450);
  });

  it("labels plain FTP as unencrypted", () => {
    expect(html({ protocol: "ftp", port: 21 })).toContain("Unencrypted");
    expect(html({ protocol: "ftps", port: 21 })).not.toContain("Unencrypted");
  });

  it("offers WebDAV with its ports, its root hint and the self-signed switch", () => {
    const smb = { ...emptyForm(), protocol: "smb" as const, port: 445 };
    expect(switchProtocol(smb, "webdav").port).toBe(80);
    expect(switchProtocol(smb, "webdavs").port).toBe(443);
    expect(html({ protocol: "webdav", port: 80 })).toContain("Unencrypted");
    expect(html({ place: "webdav", protocol: "webdav", port: 81 })).toContain("remote.php/dav");
    expect(html({ place: "webdav", protocol: "webdavs", port: 444 })).toContain("self-signed");
    expect(html({ place: "webdav", protocol: "webdav", port: 81 })).not.toContain("self-signed");
    const req = toRequest({ ...emptyForm(), protocol: "webdavs", port: 443, insecureTls: true, name: "n", host: "h" });
    expect(req.connection.insecure_tls).toBe(true);
    expect(toRequest({ ...emptyForm(), protocol: "webdav", insecureTls: true, name: "n", host: "h" }).connection.insecure_tls).toBe(false);
  });

  it("offers User-Agent only on WebDAV connections and sends its trimmed value", () => {
    for (const protocol of ["webdav", "webdavs"] as const) {
      const out = html({ protocol, port: protocol === "webdav" ? 80 : 443, userAgent: "LivingRoom/2.0" });
      expect(out).toContain("User-Agent (optional)");
      expect(out).toContain("Leave blank to use the default: ps5upload");
      expect(out).toContain('value="LivingRoom/2.0"');
      const request = toRequest({
        ...emptyForm(),
        protocol,
        name: "n",
        host: "h",
        userAgent: "  LivingRoom/2.0 (PC)  ",
      }).connection;
      expect(request.user_agent).toBe("LivingRoom/2.0 (PC)");
    }

    for (const protocol of ["smb", "ftp", "ftps", "sftp", "nfs"] as const) {
      const form = { ...emptyForm(), protocol, userAgent: "must-not-leak" };
      expect(html(form)).not.toContain("User-Agent");
      expect(toRequest(form).connection).not.toHaveProperty("user_agent");
    }
  });

  it("sends an explicit blank User-Agent to reset a WebDAV connection to the default", () => {
    const form = { ...emptyForm(), protocol: "webdavs" as const, name: "n", host: "h", userAgent: "  LivingRoom/2.0  " };
    expect(toRequest(form).connection.user_agent).toBe("LivingRoom/2.0");
    for (const blank of ["", " \t "]) {
      expect(toRequest({ ...form, userAgent: blank }).connection.user_agent).toBe("");
    }
  });

  it("reopens a saved WebDAV User-Agent for editing and keeps it across test and save drafts", () => {
    const saved: Connection = {
      id: "nas-1",
      name: "NAS",
      protocol: "webdavs",
      host: "nas",
      port: 443,
      share: "",
      user: "",
      start_path: "",
      host_key: null,
      insecure_tls: false,
      user_agent: "LivingRoom/2.0",
      has_secret: false,
    };
    const reopened = formOf(saved);
    expect(reopened.userAgent).toBe("LivingRoom/2.0");
    expect(html(reopened)).toContain('value="LivingRoom/2.0"');
    // Test drafts and Save both serialize this same form through toRequest.
    const draft = toRequest(reopened).connection;
    expect(draft.user_agent).toBe("LivingRoom/2.0");
    expect(toRequest({ ...reopened, userAgent: "Den Studio/3.0" }).connection.user_agent).toBe("Den Studio/3.0");
    expect(toRequest({ ...reopened, userAgent: " " }).connection.user_agent).toBe("");
    // Older responses have no value, and non-WebDAV responses never populate the field.
    expect(formOf({ ...saved, user_agent: undefined }).userAgent).toBe("");
    expect(formOf({ ...saved, protocol: "smb", user_agent: "stale" }).userAgent).toBe("");
  });

  it("asks for the share only on SMB and hides credentials for guests", () => {
    expect(html({ protocol: "smb" })).toContain("Share");
    expect(html({ protocol: "sftp", port: 22 })).not.toContain(">Share<");
    const guest = html({ protocol: "smb", guest: true });
    expect(guest).not.toContain("Password");
    expect(html({ protocol: "smb", guest: false })).toContain("Password");
  });

  it("offers a key file for SFTP", () => {
    expect(html({ protocol: "sftp", port: 22, guest: false, authKind: "key" })).toContain("Key file");
  });

  it("connects with one button, and offers to save anyway only after a failed try", () => {
    expect(disabledButton(html({}), "Connect")).toBe(false);
    expect(disabledButton(html({ host: "" }), "Connect")).toBe(true);
    expect(html({})).not.toContain("Save anyway");
    expect(html({}, { testResult: { ok: false, error: "nope" } })).toContain("Save anyway");
    // A server whose key is to be accepted is saved by accepting it.
    expect(html({}, { testResult: { ok: false, error: "x", host_key: "SHA256:abc" } })).not.toContain("Save anyway");
  });

  it("needs no name: the server's is used", () => {
    expect(disabledButton(html({ name: "" }), "Connect")).toBe(false);
    expect(toRequest({ ...emptyForm(), host: "10.0.0.5", share: "games" }).connection.name).toBe("10.0.0.5");
    expect(toRequest({ ...emptyForm(), host: "10.0.0.5", name: " NAS " }).connection.name).toBe("NAS");
    expect(toRequest(formForPlace(placeById("gdrive")), "Google Drive").connection.name).toBe("Google Drive");
  });

  it("asks only for what the place needs", () => {
    const nas = html({});
    for (const hidden of ["Port", "Start folder", "User-Agent", "self-signed"]) expect(nas).not.toContain(hidden);
    const dropbox = html(
      { ...formForPlace(placeById("dropbox")) },
      { service: { id: "dropbox", name: "Dropbox", available: true, key: "none", sign_in: "paste", app_folder: false } },
    );
    expect(dropbox).not.toContain("Client ID");
    expect(dropbox).not.toContain("Password");
    expect(disabledButton(dropbox, "Sign in")).toBe(false);
    const service = { id: "baidu", name: "Baidu", available: true, key: "id_and_secret", sign_in: "qr", app_folder: true } as const;
    const baidu = formForPlace(placeById("baidu"));
    expect(disabledButton(html({ ...baidu, name: "", host: "", share: "" }, { service }), "Sign in")).toBe(true);
    const filled = { ...baidu, user: "k", clientSecret: "s", share: "Games" };
    expect(disabledButton(html(filled, { service }), "Sign in")).toBe(false);
    expect(toRequest(filled, "Baidu")).toEqual({
      connection: { name: "Baidu", protocol: "baidu", host: "", port: 443, share: "Games", user: "k", start_path: "" },
      secret: { client_secret: "s" },
    });
  });

  it("counts a saved secret only for the client ID it was saved with", () => {
    const service = { id: "gdrive", name: "Google Drive", available: true, key: "id_and_secret", sign_in: "browser", app_folder: false } as const;
    const saved = { ...formForPlace(placeById("gdrive")), name: "Drive", user: "id-1" };
    const edit = { service, hasSavedSecret: true, savedUser: "id-1" };
    const kept = "Saved — leave empty to keep it";
    // The same app: its secret stays, and need not be typed again.
    expect(disabledButton(html(saved, edit), "Sign in")).toBe(false);
    expect(html(saved, edit)).toContain(kept);
    expect(disabledButton(html({ ...saved, user: " id-1 " }, edit), "Sign in")).toBe(false);
    // Another client ID is another app: the engine drops the saved secret with the ID, so it is asked for.
    const other = html({ ...saved, user: "id-2" }, edit);
    expect(disabledButton(other, "Sign in")).toBe(true);
    expect(other).not.toContain(kept);
    expect(disabledButton(html({ ...saved, user: "id-2", clientSecret: "its-own" }, edit), "Sign in")).toBe(false);
    // A key of one part (OneDrive) has no secret to ask for.
    const onedrive = { ...service, id: "onedrive", key: "id" } as const;
    const one = { ...formForPlace(placeById("onedrive")), user: "id-2" };
    expect(disabledButton(html(one, { service: onedrive, hasSavedSecret: false, savedUser: "id-1" }), "Sign in")).toBe(false);
  });

  it("takes a whole web address apart", () => {
    const next = { ...formForPlace(placeById("nextcloud")), host: "https://cloud.example.com", user: "ann" };
    expect(toRequest(next).connection).toMatchObject({
      protocol: "webdavs",
      host: "cloud.example.com",
      port: 443,
      start_path: "/remote.php/dav/files/ann",
    });
    const list = tidyAddress({ ...formForPlace(placeById("openlist")), host: "http://10.0.0.5:5244/dav/" });
    expect([list.protocol, list.host, list.port, list.startPath]).toEqual(["webdav", "10.0.0.5", 5244, "/dav"]);
    const secure = tidyAddress({ ...formForPlace(placeById("openlist")), host: "https://list.example.com" });
    expect([secure.protocol, secure.port, secure.startPath]).toEqual(["webdavs", 443, "/dav"]);
    expect(tidyAddress({ ...formForPlace(placeById("ftp")), host: "ftps://box/games" })).toMatchObject({
      protocol: "ftps",
      host: "box",
      startPath: "/games",
    });
  });

  it("takes an address apart whatever it looks like, and leaves a plain name alone", () => {
    const of = (place: Parameters<typeof placeById>[0], host: string, more: Partial<FormValue> = {}) =>
      tidyAddress({ ...formForPlace(placeById(place)), host, ...more });
    // Nextcloud without encryption (its tile starts encrypted), and one in a sub-folder.
    const plain = of("nextcloud", "http://192.168.1.5:8080");
    expect([plain.protocol, plain.host, plain.port, plain.startPath]).toEqual([
      "webdav",
      "192.168.1.5",
      8080,
      "/remote.php/dav/files/",
    ]);
    expect(of("nextcloud", "https://c.example.com/nextcloud/index.php/apps/files/").startPath).toBe(
      "/nextcloud/remote.php/dav/files/",
    );
    expect(of("nextcloud", "https://c.example.com/remote.php/dav/files/ann/My%20Games/").startPath).toBe(
      "/remote.php/dav/files/ann/My Games",
    );
    // A folder with a space, as a browser shows it; one that is no valid encoding stays as typed.
    expect(of("webdav", "http://nas/My%20Games").startPath).toBe("/My Games");
    expect(of("webdav", "http://nas/100%").startPath).toBe("/100%");
    // No scheme: the port and the folder are still found; the encryption stays as chosen.
    const bare = of("openlist", "nas.local:5245/dav/games");
    expect([bare.protocol, bare.host, bare.port, bare.startPath]).toEqual(["webdav", "nas.local", 5245, "/dav/games"]);
    // The user of an address, an SFTP address typed into FTP, and IPv6.
    const ssh = of("ftp", "sftp://ann@box:2222/home/ann");
    expect([ssh.place, ssh.protocol, ssh.user, ssh.host, ssh.port, ssh.startPath, ssh.guest]).toEqual([
      "sftp",
      "sftp",
      "ann",
      "box",
      2222,
      "/home/ann",
      false,
    ]);
    expect(of("webdav", "http://[fd00::5]:8080/dav").host).toBe("fd00::5");
    // A scheme this place has no use for changes neither the protocol nor a port already typed.
    const odd = of("sftp", "https://box/x", { port: 2200 });
    expect([odd.protocol, odd.port, odd.host]).toEqual(["sftp", 2200, "box"]);
    // Nothing to take apart: the very same form comes back (no change, no loop on leaving the field).
    for (const host of ["nas.local", "10.0.0.5", "fe80::1", ""]) {
      const form = { ...formForPlace(placeById("webdav")), host };
      expect(tidyAddress(form)).toBe(form);
    }
    // Tidied once is tidied.
    expect(tidyAddress(bare)).toBe(bare);
  });

  it("offers a switch for encryption where the place has both, also for Nextcloud", () => {
    const nextcloud = formForPlace(placeById("nextcloud"));
    expect(nextcloud.protocol).toBe("webdavs");
    expect(html(nextcloud)).toContain("Encrypted connection");
    expect(switchProtocol(nextcloud, "webdav").port).toBe(80);
    expect(html(formForPlace(placeById("sftp")))).not.toContain("Encrypted connection");
  });

  it("says what went wrong in the app's words, with the server's under Details", () => {
    const out = html({}, { testResult: { ok: false, error: "STATUS_LOGON_FAILURE", code: "auth_failed" } });
    expect(out).toContain("was not accepted");
    expect(out).toContain("Details");
    expect(out).toContain("STATUS_LOGON_FAILURE");
  });

  it("shows why a test failed, with the hint", () => {
    const out = html({}, { testResult: { ok: false, error: "Sign-in failed: x", hint: "Check the password." } });
    expect(out).toContain("Sign-in failed");
    expect(out).toContain("Check the password.");
  });

  it("asks to accept a new SFTP host key", () => {
    const out = html(
      { protocol: "sftp", port: 22 },
      { testResult: { ok: false, error: "Sign-in failed: unknown host key", host_key: "SHA256:abc" } },
    );
    expect(out).toContain("SHA256:abc");
    expect(out).toContain("Accept");
  });

  it("splits a share typed with folders into share and start folder (Discord report)", () => {
    const t = tidySmbAddress({ ...emptyForm(), host: "nas", share: "XXX/YYY/ZZZ" });
    expect([t.host, t.share, t.startPath]).toEqual(["nas", "XXX", "/YYY/ZZZ"]);
    const lead = tidySmbAddress({ ...emptyForm(), host: "nas", share: "\\XXX\\YYY\\", startPath: "/ZZZ" });
    expect([lead.share, lead.startPath]).toEqual(["XXX", "/YYY/ZZZ"]);
  });

  it("splits a whole address pasted into Server or Share", () => {
    const unc = tidySmbAddress({ ...emptyForm(), host: "\\\\nas\\Media\\Games\\PS5" });
    expect([unc.host, unc.share, unc.startPath]).toEqual(["nas", "Media", "/Games/PS5"]);
    const url = tidySmbAddress({ ...emptyForm(), host: "smb://nas:4455/Media" });
    expect([url.host, url.port, url.share, url.startPath]).toEqual(["nas", 4455, "Media", ""]);
    const inShare = tidySmbAddress({ ...emptyForm(), host: "", share: "SMB://nas/Media/Games" });
    expect([inShare.host, inShare.share, inShare.startPath]).toEqual(["nas", "Media", "/Games"]);
    // A share already typed wins over the path in Server.
    const both = tidySmbAddress({ ...emptyForm(), host: "//nas/Other", share: "Media" });
    expect([both.host, both.share]).toEqual(["nas", "Media"]);
  });

  it("leaves a plain SMB form and other protocols alone", () => {
    const plain = { ...emptyForm(), host: "10.0.0.5", share: "games", startPath: "/ps5" };
    expect(tidySmbAddress(plain)).toBe(plain);
    const ipv6 = { ...emptyForm(), host: "fe80::1", share: "games" };
    expect(tidySmbAddress(ipv6)).toBe(ipv6);
    const ftp = { ...emptyForm(), protocol: "ftp" as const, host: "ftp://x/y", share: "a/b" };
    expect(tidySmbAddress(ftp)).toBe(ftp);
  });

  it("sends the tidied address and enables Connect for a pasted UNC path", () => {
    const { connection } = toRequest({ ...emptyForm(), name: "NAS", host: "\\\\nas\\Media\\Games", share: "" });
    expect([connection.host, connection.share, connection.start_path]).toEqual(["nas", "Media", "/Games"]);
    const out = html({ host: "\\\\nas\\Media", share: "" });
    expect(disabledButton(out, "Connect")).toBe(false);
  });

  it("explains a missing share in words, naming it", () => {
    const out = html(
      { share: "XXX" },
      {
        testResult: {
          ok: false,
          error: "No share named 'XXX' on this server (STATUS_BAD_NETWORK_NAME).",
          hint: "engine hint",
        },
      },
    );
    expect(out).toContain("No share named &#x27;XXX&#x27; on this server. The share is the first folder name only");
    expect(out).not.toContain("engine hint");
    const old = html({ share: "A" }, { testResult: { ok: false, error: "Protocol error: STATUS_BAD_NETWORK_NAME during TreeConnect" } });
    expect(old).toContain("No share named &#x27;A&#x27;");
  });
});

describe("places", () => {
  it("knows a saved connection's place again", () => {
    for (const p of PLACES) {
      const { connection: c } = toRequest({ ...formForPlace(p), host: "h", user: "ann" }, "x");
      expect(placeOf({ protocol: c.protocol, start_path: c.start_path ?? "", port: c.port }).id, p.id).toBe(p.id);
    }
    expect(placeOf({ protocol: "ftps", start_path: "", port: 21 }).id).toBe("ftp");
  });
});
