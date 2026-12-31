import { useEffect, useRef, useState } from "react";
import { Search, Server, ShieldAlert } from "lucide-react";
import { ApiError } from "../api";
import { errorText } from "../home/Home";
import { t } from "../strings";
import { formatDate } from "../time";
import { Modal } from "../ui/Modal";
import { refocusIfLost } from "../ui/restoreFocus";
import { topModal } from "../nav";
import { PhoneHandoff } from "../ui/PhoneHandoff";
import { isWebdavShareProto, userAgentProblem } from "../../lib/userAgent";
import {
  discoverShares,
  hostKeyAsk,
  isClearText,
  parseServer,
  PROTO_PORT,
  protoOf,
  saveShare,
  schemeOf,
  SHARE_PROTOS,
  shareAddress,
  smbCallErrorText,
  withScheme,
  type HostKeyAsk,
  type ShareForm,
  type ShareProto,
  type SmbShare,
} from "./smb";

/** The dialog's fields as typed. */
export interface ShareFields {
  proto: ShareProto;
  server: string;
  /** FTP / WebDAV: a port over the kind's usual one ("" = usual). */
  port: string;
  share: string;
  user: string;
  password: string;
  domain: string;
  folder: string;
  /** FTP and SFTP: paths from the server's top folder. */
  fromRoot: boolean;
  name: string;
  /** SFTP: a private key's text to save ("" = keep the saved one, or none). */
  sshKey: string;
  /** SFTP: forget the saved key. */
  dropKey: boolean;
  /** WebDAV: User-Agent for this server; blank uses the helper's default. */
  userAgent: string;
}

/** The picker's names: protocol names, the same in every language. */
const PROTO_LABEL: Record<ShareProto, string> = {
  smb: "SMB",
  ftp: "FTP",
  ftps: "FTPS",
  webdav: "WebDAV",
  webdavs: "WebDAV (HTTPS)",
  sftp: "SFTP",
};

const isFtp = (p: ShareProto) => p === "ftp" || p === "ftps";
/** Kinds whose address is a host and port (no folder in it) and that can start at "/". */
const isHostOnly = (p: ShareProto) => isFtp(p) || p === "sftp";

export function fieldsOf(s: SmbShare | null): ShareFields {
  const empty: ShareFields = {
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
  };
  if (!s) return empty;
  const proto = protoOf(s);
  const host = s.host.includes(":") ? `[${s.host}]` : s.host;
  const common = { ...empty, proto, user: s.user, folder: s.start_path, name: s.name };
  if (proto === "smb") {
    return { ...common, server: s.port && s.port !== 445 ? `${host}:${s.port}` : s.host, share: s.share, domain: s.domain };
  }
  const base = (s.base ?? "").split("/").filter(Boolean).join("/");
  return {
    ...common,
    // WebDAV: the address with its DAV folder, as it was pasted (the helper takes the folder from it).
    server: isHostOnly(proto) ? host : `${schemeOf(proto)}://${host}${base ? `/${base}` : ""}`,
    port: s.port && s.port !== PROTO_PORT[proto] ? String(s.port) : "",
    fromRoot: s.from_root === true,
    userAgent: isWebdavShareProto(proto) ? (s.user_agent ?? "") : "",
  };
}

/** The port box as a number: null when empty, NaN when it is not a port. */
function portOf(f: ShareFields): number | null {
  const p = f.port.trim();
  if (!p) return null;
  return /^\d{1,5}$/.test(p) && +p > 0 && +p < 65536 ? +p : NaN;
}

/**
 * Why the fields cannot be sent yet (checked before any call), or null. `protocols` is what the
 * helper can save (null: an older helper, SMB only).
 */
export function fieldsProblem(f: ShareFields, protocols: ShareProto[] | null = null): string | null {
  if (!f.server.trim()) return t("cw_files_smb_need_server");
  const typed = parseServer(f.server).proto;
  if (f.proto !== "smb" || (typed && typed !== "smb")) {
    if (!protocols || !protocols.includes(typed ?? f.proto)) return t("cw_files_net_old_helper");
  }
  if (f.proto === "smb") {
    // "smb://nas/Share" in the server box names the share too.
    if (!f.share.trim() && !/^(smb:\/\/|\\\\|\/\/)[^/\\]+[/\\][^/\\]+/i.test(f.server.trim())) return t("cw_files_smb_need_share");
    return null;
  }
  if (Number.isNaN(portOf(f))) return t("cw_files_net_bad_port");
  if (isWebdavShareProto(f.proto) && userAgentProblem(f.userAgent)) return t("cw_files_net_err_bad_user_agent");
  if (f.proto === "sftp") {
    if (!f.user.trim()) return t("cw_files_net_sftp_need_user");
    if (f.sshKey.trim() && !/^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(f.sshKey.trim())) return t("cw_files_net_err_key_format");
  }
  return null;
}

/** SFTP: a saved key is kept unless a new one is given or it is dropped. */
export function keptKey(f: ShareFields, share: SmbShare | null): boolean {
  return !!share?.has_key && !f.dropKey && !f.sshKey.trim();
}

/**
 * What Save sends. Editing with the password box left empty keeps the saved password; an older
 * helper (`protocols` null) is never sent a kind (it keeps SMB shares only).
 */
export function saveBody(f: ShareFields, share: SmbShare | null, protocols: ShareProto[] | null): ShareForm {
  const smb = f.proto === "smb";
  const port = portOf(f);
  return {
    ...(share ? { id: share.id } : {}),
    name: f.name.trim(),
    ...(protocols ? { proto: f.proto } : {}),
    server: smb ? f.server.trim() : withScheme(f.server.trim(), f.proto),
    ...(!smb && port ? { port } : {}),
    share: smb ? f.share.trim() : "",
    user: f.user.trim(),
    ...(share && share.has_password && !f.password ? {} : { password: f.password }),
    domain: smb ? f.domain.trim() : "",
    start_path: f.folder.trim(),
    ...(isHostOnly(f.proto) ? { from_root: f.fromRoot } : {}),
    ...(f.proto === "sftp" && f.sshKey.trim() ? { ssh_key: `${f.sshKey.trim()}\n` } : {}),
    ...(f.proto === "sftp" && f.dropKey && !f.sshKey.trim() ? { drop_key: true } : {}),
    // WebDAV only; always sent for it, "" included (clears the saved one back to the default).
    ...(isWebdavShareProto(f.proto) ? { user_agent: f.userAgent.trim() } : {}),
  };
}

/** The text a failed save / listing shows in the dialog. */
export function shareErrorText(e: unknown): string {
  // SFTP: a key the PS5 cannot use says why (a passphrase, a kind it does not take).
  if (e instanceof ApiError && (e.code === "smb_auth" || e.code === "bad_key")) {
    const detail = e.body && typeof e.body === "object" ? (e.body as Record<string, unknown>).detail : undefined;
    if (detail === "key_passphrase") return t("cw_files_net_err_key_passphrase");
    if (e.code === "bad_key" || (typeof detail === "string" && detail.startsWith("key_"))) return t("cw_files_net_err_key_format");
  }
  const own = smbCallErrorText(e);
  // A failed TLS handshake says why (an old TLS version, a server that only speaks TLS 1.3...).
  if (own && e instanceof ApiError && e.code === "tls_failed" && e.body && typeof e.body === "object") {
    const detail = (e.body as Record<string, unknown>).detail;
    if (typeof detail === "string" && detail.trim()) return `${own} (${detail.trim()})`;
  }
  return own ?? errorText(e) ?? t("cw_files_smb_err_generic");
}

/** Saved, or the certificate question to ask, or the failure to show. */
export type SubmitResult = { saved: SmbShare } | { ask: HostKeyAsk } | { error: string };

/** Save once; a TLS server whose certificate is not trusted yet answers with the question to ask. */
export async function submitShare(body: ShareForm, save: typeof saveShare = saveShare): Promise<SubmitResult> {
  try {
    return { saved: (await save(body)).share };
  } catch (e) {
    const ask = hostKeyAsk(e);
    return ask ? { ask } : { error: shareErrorText(e) };
  }
}

/**
 * The certificate a TLS server shows, to trust before it is saved: its fingerprint, who it is
 * for and from, and until when. A changed one shows the one trusted before too, with a warning.
 */
export function HostKeyPanel({
  ask,
  old,
  busy,
  onTrust,
  onCancel,
  ssh = false,
}: {
  ask: HostKeyAsk;
  /** The fingerprint trusted before (a changed certificate), "" when unknown. */
  old: string;
  busy: boolean;
  onTrust: () => void;
  onCancel: () => void;
  /** An SFTP server: its key, not a certificate. */
  ssh?: boolean;
}) {
  const changed = ask.kind === "changed";
  const k = (cert: string, key: string) => (ssh ? key : cert);
  const row = (label: string, value: string, attr: string) =>
    value ? (
      <div data-key-row={attr}>
        <dt className="cw-dim">{label}</dt>
        <dd className="cw-mono">{value}</dd>
      </div>
    ) : null;
  return (
    <section className="cw-hostkey" data-hostkey={ask.kind} role="alertdialog" aria-label={t(changed ? k("cw_files_net_key_changed_title", "cw_files_net_ssh_key_changed_title") : k("cw_files_net_key_unknown_title", "cw_files_net_ssh_key_unknown_title"))}>
      <h3 className={changed ? "cw-field-error" : undefined}>
        <ShieldAlert aria-hidden /> {t(changed ? k("cw_files_net_key_changed_title", "cw_files_net_ssh_key_changed_title") : k("cw_files_net_key_unknown_title", "cw_files_net_ssh_key_unknown_title"))}
      </h3>
      <p className={changed ? "cw-field-error" : "cw-dim"}>{t(changed ? k("cw_files_net_key_changed_body", "cw_files_net_ssh_key_changed_body") : k("cw_files_net_key_unknown_body", "cw_files_net_ssh_key_unknown_body"))}</p>
      <dl className="cw-hostkey-list">
        {changed ? row(t("cw_files_net_fingerprint_old"), old, "old") : null}
        {row(t(changed ? "cw_files_net_fingerprint_new" : "cw_files_net_fingerprint"), ask.fingerprint, "fingerprint")}
        {row(t("cw_files_net_subject"), ask.subject, "subject")}
        {row(t("cw_files_net_issuer"), ask.issuer, "issuer")}
        {ask.notAfter ? row(t("cw_files_net_expires"), formatDate(ask.notAfter * 1000), "expires") : null}
      </dl>
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" onClick={onCancel}>
          <span>{t("cw_dialog_cancel")}</span>
        </button>
        <button
          type="button"
          className={`cw-focusable cw-button${changed ? " is-danger" : " is-primary"}`}
          data-action="trust-key"
          data-nav-default=""
          aria-busy={busy || undefined}
          onClick={onTrust}
        >
          <span>{busy ? t("cw_files_smb_connecting") : t(changed ? k("cw_files_net_trust_new", "cw_files_net_ssh_trust_new") : "cw_files_net_trust")}</span>
        </button>
      </div>
    </section>
  );
}

/** The longest key text the helper keeps (smb_shares.h SMB_KEY_MAX, less the line end). */
const SSH_KEY_MAX = 8000;

/** A picked key file that cannot be a key the PS5 takes (too large to be one), in words; null when it may be. */
export function keyFileProblem(size: number): string | null {
  return size > SSH_KEY_MAX ? t("cw_files_net_err_key_format") : null;
}

/**
 * SFTP's private key: pasted, or read from a file (an ed25519 or RSA key without a passphrase).
 * It goes to the PS5 once, is stored there encrypted, and never comes back: editing shows only
 * that one is saved, with a switch to forget it.
 */
export function SshKeyField({
  value,
  saved,
  kept,
  drop,
  onChange,
  onDrop,
}: {
  value: string;
  saved: boolean;
  kept: boolean;
  drop: boolean;
  onChange: (v: string) => void;
  onDrop: (d: boolean) => void;
}) {
  // A file too large to be a key: said, instead of picking nothing without a word.
  const [fileError, setFileError] = useState<string | null>(null);
  const pickFile = (file: File | undefined) => {
    if (!file) return;
    const why = keyFileProblem(file.size);
    setFileError(why);
    if (why) return;
    const r = new FileReader();
    r.onload = () => {
      if (typeof r.result === "string") onChange(r.result);
    };
    r.readAsText(file);
  };
  return (
    <div className="cw-field" data-field="ssh_key">
      <span className="cw-dim">{t("cw_files_net_ssh_key")}</span>
      <textarea
        className="cw-focusable cw-input cw-mono"
        rows={3}
        value={value}
        maxLength={SSH_KEY_MAX}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        placeholder={kept ? t("cw_files_net_ssh_key_saved") : t("cw_files_net_ssh_key_hint")}
        onChange={(e) => {
          setFileError(null);
          onChange(e.target.value);
        }}
      />
      <input
        className="cw-focusable"
        type="file"
        aria-label={t("cw_files_net_ssh_key_pick")}
        onChange={(e) => pickFile(e.target.files?.[0])}
      />
      {fileError ? (
        <p className="cw-field-error" role="alert">
          {fileError}
        </p>
      ) : null}
      {saved ? (
        <button type="button" role="switch" aria-checked={drop} className="cw-focusable cw-button" data-field="drop_key" onClick={() => onDrop(!drop)}>
          <span>{t("cw_files_net_ssh_key_drop")}</span>
          <span className={`cw-tag${drop ? " is-on" : ""}`}>{t(drop ? "cw_settings_on" : "cw_settings_off")}</span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * Add or edit a network server:its kind (SMB, FTP, FTPS, WebDAV, WebDAV over HTTPS), then the
 * server (a pasted ftp://, ftps://, http(s)://, dav(s):// address picks the kind), and per kind:
 * SMB's share (or "Find shares") and domain; FTP's port and "paths from the server's top folder";
 * WebDAV's port and optional User-Agent. User and password (empty user = guest), a folder to open at, and a name. Save
 * signs in and opens the folder first; it is saved only when that works. A TLS server whose
 * certificate is new or changed asks first (fingerprint, subject, issuer, expiry), and "Trust"
 * saves again with that fingerprint. Editing leaves the password box empty: left empty, the saved
 * password stays. ○ / Cancel closes without saving.
 */
export function ShareDialog({
  share,
  protocols = null,
  onSaved,
  onCancel,
}: {
  /** The server to edit; null adds one. */
  share: SmbShare | null;
  /** The kinds the helper can save; null: an older helper (SMB only). */
  protocols?: ShareProto[] | null;
  onSaved: (s: SmbShare) => void;
  onCancel: () => void;
}) {
  const [f, setF] = useState<ShareFields>(() => fieldsOf(share));
  const [busy, setBusy] = useState<"save" | "find" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ name: string; remark: string }[] | null>(null);
  const [ask, setAsk] = useState<HostKeyAsk | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Save turns into the trust question (its buttons replace the form's) and back: focus follows
  // instead of falling out of the dialog, where the D-pad would start over at the top of the form.
  useEffect(() => {
    refocusIfLost(topModal(), ask ? ['[data-action="trust-key"]'] : ['[data-action="smb-save"]']);
  }, [ask]);
  const set = (k: keyof ShareFields) => (v: string) => {
    setF((o) => ({ ...o, [k]: v }));
    setError(null);
    setAsk(null);
  };
  /** A kind the picker offers: one the helper can save, and only the saved one's kind when editing. */
  const offered = (p: ShareProto) => (share ? p === protoOf(share) : p === "smb" || (protocols?.includes(p) ?? false));
  const setServer = (v: string) => {
    const typed = parseServer(v).proto;
    setF((o) => {
      const proto = typed && offered(typed) ? typed : o.proto;
      // A User-Agent belongs to WebDAV only: another kind drops it instead of keeping it for later.
      return { ...o, server: v, proto, ...(isWebdavShareProto(proto) ? {} : { userAgent: "" }) };
    });
    setError(null);
    setAsk(null);
  };
  const pick = (p: ShareProto) => {
    if (!offered(p)) return;
    setF((o) => ({
      ...o,
      proto: p,
      server: withScheme(o.server, p),
      ...(isWebdavShareProto(p) ? {} : { userAgent: "" }),
    }));
    setError(null);
    setAsk(null);
  };

  const find = () => {
    if (busy) return;
    if (!f.server.trim()) {
      setError(t("cw_files_smb_need_server"));
      return;
    }
    setBusy("find");
    setError(null);
    // Editing with the box left empty: the helper looks with the saved password (same server and user).
    const kept = share && share.has_password && !f.password;
    discoverShares({
      ...(kept ? { id: share.id } : { password: f.password }),
      server: f.server.trim(),
      user: f.user,
      domain: f.domain,
    }).then(
      (d) => {
        if (!mounted.current) return;
        setBusy(null);
        setFound(d.shares);
        if (!d.shares.length) setError(t("cw_files_smb_none_found"));
        if (d.share && !f.share) setF((o) => ({ ...o, share: d.share, folder: o.folder || d.path }));
      },
      (e: unknown) => {
        if (!mounted.current) return;
        setBusy(null);
        setError(`${t("cw_files_smb_find_failed")} ${shareErrorText(e)}`);
      },
    );
  };

  const save = (hostKey?: string) => {
    if (busy) return;
    const why = fieldsProblem(f, protocols);
    if (why) {
      setError(why);
      return;
    }
    setBusy("save");
    setError(null);
    const body = saveBody(f, share, protocols);
    void submitShare(hostKey ? { ...body, host_key: hostKey } : body).then((r) => {
      if (!mounted.current) return;
      setBusy(null);
      if ("saved" in r) onSaved(r.saved);
      else if ("ask" in r) setAsk(r.ask);
      else setError(r.error);
    });
  };

  const title = share ? t("cw_files_smb_edit_title", { name: share.name }) : t("cw_files_smb_add_title");
  const field = (k: "server" | "port" | "share" | "user" | "password" | "domain" | "folder" | "name", label: string, opts: { type?: string; hint?: string; first?: boolean } = {}) => (
    <label className="cw-field">
      <span className="cw-dim">{label}</span>
      <input
        className="cw-focusable cw-input"
        type={opts.type ?? "text"}
        inputMode={k === "port" ? "numeric" : undefined}
        value={f[k]}
        data-field={k}
        data-nav-default={opts.first ? "" : undefined}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        placeholder={opts.hint}
        onChange={(e) => (k === "server" ? setServer(e.target.value) : set(k)(e.target.value))}
      />
    </label>
  );
  const smb = f.proto === "smb";
  const ftp = isHostOnly(f.proto);
  const sftp = f.proto === "sftp";
  const serverHint = smb
    ? t("cw_files_smb_server_hint")
    : sftp
      ? t("cw_files_net_server_hint_sftp")
      : ftp
        ? t("cw_files_net_server_hint_ftp")
        : t("cw_files_net_server_hint_dav");
  const port = portOf(f);
  const address = f.server.trim()
    ? (() => {
        const typed = parseServer(f.server);
        return smb
          ? f.share
            ? shareAddress({ host: f.server, port: 445, share: f.share })
            : ""
          : shareAddress({
              proto: f.proto,
              host: typed.host,
              port: port && !Number.isNaN(port) ? port : (typed.port ?? PROTO_PORT[f.proto]),
              share: "",
              base: ftp ? "" : typed.path,
              start_path: ftp ? f.folder || typed.path : f.folder,
            });
      })()
    : "";

  return (
    <Modal label={title} className="cw-share-dialog" onBack={onCancel}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <h2 className="cw-sheet-title">
          <Server aria-hidden /> {title}
        </h2>
        <div className="cw-share-kinds" role="group" aria-label={t("cw_files_net_kind")} data-nav-list>
          {SHARE_PROTOS.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={f.proto === p}
              disabled={!offered(p)}
              className="cw-focusable cw-button"
              data-proto={p}
              onClick={() => pick(p)}
            >
              <span>{PROTO_LABEL[p]}</span>
            </button>
          ))}
        </div>
        {!protocols && !share ? (
          <p className="cw-dim" data-old-helper="">
            {t("cw_files_net_old_helper")}
          </p>
        ) : null}
        <div className="cw-share-grid">
          {field("server", t("cw_files_smb_server"), { hint: serverHint, first: true })}
          {smb ? (
            <div className="cw-share-row">
              {field("share", t("cw_files_smb_share"))}
              <button
                type="button"
                className="cw-focusable cw-button"
                data-action="smb-find"
                aria-busy={busy === "find" || undefined}
                onClick={find}
              >
                <Search aria-hidden />
                <span>{busy === "find" ? t("cw_home_loading") : t("cw_files_smb_find")}</span>
              </button>
            </div>
          ) : (
            field("port", t("cw_files_net_port"), { hint: t("cw_files_net_port_hint", { port: PROTO_PORT[f.proto] }) })
          )}
          {smb && found && found.length ? (
            <ul className="cw-share-found" data-nav-list aria-label={t("cw_files_smb_found")}>
              {found.map((s) => (
                <li key={s.name}>
                  <button
                    type="button"
                    className={`cw-focusable cw-button${s.name === f.share ? " is-primary" : ""}`}
                    data-found={s.name}
                    onClick={() => set("share")(s.name)}
                  >
                    <span>{s.name}</span>
                    {s.remark ? <span className="cw-dim"> {s.remark}</span> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {field("user", t("cw_files_smb_user"), { hint: sftp ? undefined : t("cw_files_smb_user_hint") })}
          {field("password", t("cw_files_smb_password"), {
            type: "password",
            hint: share?.has_password ? t("cw_files_smb_password_kept") : undefined,
          })}
          {smb ? field("domain", t("cw_files_smb_domain"), { hint: t("cw_files_smb_optional") }) : null}
          {sftp ? (
            <SshKeyField
              value={f.sshKey}
              saved={!!share?.has_key}
              kept={keptKey(f, share)}
              drop={f.dropKey}
              onChange={(v) => set("sshKey")(v)}
              onDrop={(d) => {
                setF((o) => ({ ...o, dropKey: d, sshKey: d ? "" : o.sshKey }));
                setAsk(null);
              }}
            />
          ) : null}
          {field("folder", t("cw_files_smb_folder"), { hint: t("cw_files_smb_optional") })}
          {field("name", t("cw_files_smb_name"), { hint: address || t("cw_files_smb_optional") })}
          {ftp ? (
            <div className="cw-field">
              <button
                type="button"
                role="switch"
                aria-checked={f.fromRoot}
                className="cw-focusable cw-button"
                data-field="from_root"
                onClick={() => {
                  setF((o) => ({ ...o, fromRoot: !o.fromRoot }));
                  setAsk(null);
                }}
              >
                <span>{t("cw_files_net_from_root")}</span>
                <span className={`cw-tag${f.fromRoot ? " is-on" : ""}`}>{t(f.fromRoot ? "cw_settings_on" : "cw_settings_off")}</span>
              </button>
              <span className="cw-dim">{t("cw_files_net_from_root_hint")}</span>
            </div>
          ) : null}
        </div>
        {isWebdavShareProto(f.proto) ? (
          <label className="cw-field">
            <span className="cw-dim">{t("cw_files_net_user_agent")}</span>
            <input
              className="cw-focusable cw-input"
              type="text"
              value={f.userAgent}
              data-field="user_agent"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={t("cw_files_net_user_agent_placeholder")}
              onChange={(e) => set("userAgent")(e.target.value)}
            />
            <span className="cw-dim">{t("cw_files_net_user_agent_hint")}</span>
          </label>
        ) : null}
        {isClearText(f.proto) ? (
          <p className="cw-field-error" data-clear-text="">
            {t("cw_files_net_clear_text")}
          </p>
        ) : null}
        {ask ? (
          <HostKeyPanel
            ask={ask}
            old={share?.host_key ?? ""}
            ssh={sftp}
            busy={busy === "save"}
            onTrust={() => save(ask.fingerprint)}
            onCancel={() => setAsk(null)}
          />
        ) : null}
        {error ? (
          <p className="cw-field-error" role="alert">
            {error}
          </p>
        ) : null}
        <PhoneHandoff />
        {ask ? null : (
          <div className="cw-dialog-buttons">
            <button type="button" className="cw-focusable cw-button" onClick={onCancel}>
              <span>{t("cw_dialog_cancel")}</span>
            </button>
            <button type="submit" className="cw-focusable cw-button is-primary" data-action="smb-save" aria-busy={busy === "save" || undefined}>
              <span>{busy === "save" ? t("cw_files_smb_connecting") : t("cw_files_smb_save")}</span>
            </button>
          </div>
        )}
      </form>
    </Modal>
  );
}
