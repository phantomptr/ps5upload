// Servers on the PS5 (#498): the network servers PS5Upload Minion uses on the console (its Files,
// and the game Library it builds from them): SMB shares, and on a helper that lists them, FTP,
// FTPS and WebDAV servers. They are kept on the console, so they are managed here per PS5; a
// server saved on this computer can be copied over (its password is typed again: the console
// keeps its own, encrypted; its trusted certificate goes with it).

import { useCallback, useEffect, useRef, useState } from "react";
import { useOnChange } from "../../lib/useOnChange";
import { AlertTriangle, HardDrive, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";

import { Button, Card, Input, SegmentedControl, Toggle } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import {
  CONSOLE_SHARE_PROTOS,
  ConsoleShareError,
  listConsoleSharesInfo,
  removeConsoleShare,
  saveConsoleShare,
  type ConsoleHostKey,
  type ConsoleShare,
  type ConsoleShareInput,
  type ConsoleShareProto,
} from "../../api/consoleShares";
import type { Connection } from "../../api/remote";
import { isWebdavShareProto, userAgentProblem } from "../../lib/userAgent";
import { DEFAULT_USER_AGENT } from "./ConnectionForm";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

/** The port each kind uses when none is typed. */
const PROTO_PORT: Record<ConsoleShareProto, number> = { smb: 445, ftp: 21, ftps: 21, webdav: 80, webdavs: 443, sftp: 22 };
const PROTO_LABEL: Record<ConsoleShareProto, string> = {
  smb: "SMB",
  ftp: "FTP",
  ftps: "FTPS",
  webdav: "WebDAV",
  webdavs: "WebDAV (HTTPS)",
  sftp: "SFTP",
};
/** Kinds whose address is a host and port and that can start at the server's "/" (FTP, SFTP). */
const isFtp = (p: ConsoleShareProto) => p === "ftp" || p === "ftps" || p === "sftp";
/** The password crosses the network as plain text. */
export const isClearText = (p: ConsoleShareProto) => p === "ftp" || p === "webdav";
/**
 * Switching the kind clears a trusted certificate (another server) and, when leaving WebDAV,
 * its User-Agent too: it is never kept around for another kind.
 */
export function switchShareProto(f: ShareForm, proto: ConsoleShareProto): ShareForm {
  return { ...f, proto, host_key: "", userAgent: isWebdavShareProto(proto) ? f.userAgent : "" };
}

export interface ShareForm {
  /** "" while adding. */
  id: string;
  name: string;
  proto: ConsoleShareProto;
  server: string;
  /** FTP / WebDAV: "" = the kind's usual port. */
  port: string;
  share: string;
  start_path: string;
  user: string;
  password: string;
  domain: string;
  /** FTP: paths from the server's "/". */
  from_root: boolean;
  /** The certificate fingerprint to send: the one this computer trusts, or the one just trusted. */
  host_key: string;
  /** Prefilled from a server on this computer: its password must be typed again. */
  fromPc: boolean;
  /** SFTP: a private key's text to send ("" = keep the console's saved one, or none). */
  ssh_key: string;
  /** WebDAV: User-Agent for this connection; blank uses the helper's default. */
  userAgent: string;
}

export const emptyShareForm = (): ShareForm => ({
  id: "",
  name: "",
  proto: "smb",
  server: "",
  port: "",
  share: "",
  start_path: "",
  user: "",
  password: "",
  domain: "",
  from_root: false,
  host_key: "",
  fromPc: false,
  ssh_key: "",
  userAgent: "",
});

const portText = (proto: ConsoleShareProto, port: number) => (port && port !== PROTO_PORT[proto] ? String(port) : "");
const bracketed = (host: string) => (host.includes(":") ? `[${host}]` : host);

export function formOfShare(s: ConsoleShare): ShareForm {
  const base = { ...emptyShareForm(), id: s.id, name: s.name, proto: s.proto, start_path: s.start_path, user: s.user };
  if (s.proto === "smb") {
    return { ...base, server: s.port && s.port !== 445 ? `${s.host}:${s.port}` : s.host, share: s.share, domain: s.domain };
  }
  const dav = s.base.split("/").filter(Boolean).join("/");
  return {
    ...base,
    // WebDAV: the address with its DAV folder (the console takes the folder from it).
    server: isFtp(s.proto) ? bracketed(s.host) : `${s.proto === "webdavs" ? "https" : "http"}://${bracketed(s.host)}${dav ? `/${dav}` : ""}`,
    port: portText(s.proto, s.port),
    from_root: s.from_root,
    userAgent: isWebdavShareProto(s.proto) ? (s.user_agent ?? "") : "",
  };
}

/** Whether the console can keep a server of this computer's kind (never NFS). */
export function consoleProtoOf(c: Connection): ConsoleShareProto | null {
  return (CONSOLE_SHARE_PROTOS as readonly string[]).includes(c.protocol) ? (c.protocol as ConsoleShareProto) : null;
}

/** A server saved on this computer, as a new server for the console. */
export function formOfConnection(c: Connection): ShareForm {
  const proto = consoleProtoOf(c) ?? "smb";
  const f: ShareForm = {
    ...emptyShareForm(),
    name: c.name,
    proto,
    user: c.user,
    fromPc: true,
    userAgent: isWebdavShareProto(proto) ? (c.user_agent ?? "") : "",
  };
  if (proto === "smb") {
    return {
      ...f,
      server: c.port && c.port !== 445 ? `${c.host}:${c.port}` : c.host,
      share: c.share,
      start_path: c.start_path.replace(/^\/+|\/+$/g, ""),
    };
  }
  return {
    ...f,
    server: bracketed(c.host),
    port: portText(proto, c.port),
    // WebDAV: the engine's start folder is a path on the server; the console reads it under "/".
    start_path: c.start_path.replace(/^\/+|\/+$/g, ""),
    from_root: isFtp(proto) ? c.from_root === true : false,
    // The fingerprint this computer accepted: the console does not ask again for the same certificate.
    host_key: c.host_key && c.host_key.startsWith("SHA256:") ? c.host_key : "",
  };
}

function portOf(f: ShareForm): number | null {
  const p = f.port.trim();
  if (!p) return null;
  return /^\d{1,5}$/.test(p) && +p > 0 && +p < 65536 ? +p : NaN;
}

/**
 * What the console is sent: no password when editing and none was typed (the saved one stays).
 * `protocols` null is an older helper (SMB only): it is never sent a kind.
 */
export function shareInput(f: ShareForm, protocols: ConsoleShareProto[] | null = null): ConsoleShareInput {
  const smb = f.proto === "smb";
  const port = portOf(f);
  return {
    ...(f.id ? { id: f.id } : {}),
    name: f.name.trim(),
    ...(protocols ? { proto: f.proto } : {}),
    server: f.server.trim(),
    ...(!smb && port ? { port } : {}),
    share: smb ? f.share.trim() : "",
    start_path: f.start_path.trim().replace(/^\/+|\/+$/g, ""),
    user: f.user.trim(),
    domain: smb ? f.domain.trim() : "",
    ...(f.id && !f.password ? {} : { password: f.password }),
    ...(isFtp(f.proto) ? { from_root: f.from_root } : {}),
    ...(!smb && f.host_key ? { host_key: f.host_key } : {}),
    ...(f.proto === "sftp" && f.ssh_key.trim() ? { ssh_key: `${f.ssh_key.trim()}\n` } : {}),
    // WebDAV only; always sent for it, "" included (clears the saved one back to the default).
    ...(isWebdavShareProto(f.proto) ? { user_agent: f.userAgent.trim() } : {}),
  };
}

/** The WebDAV-only User-Agent input of the console server form. */
export function ShareUserAgentField({ form, tr, set }: { form: ShareForm; tr: Tr; set: (p: Partial<ShareForm>) => void }) {
  if (!isWebdavShareProto(form.proto)) return null;
  return (
    <Input
      label={tr("conn_user_agent", undefined, "User-Agent (optional)")}
      value={form.userAgent}
      placeholder={DEFAULT_USER_AGENT}
      autoComplete="off"
      spellCheck={false}
      hint={tr("conn_user_agent_hint", undefined, "Leave blank to use the default: ps5upload. Applies only to this WebDAV connection.")}
      onChange={(e) => set({ userAgent: e.target.value })}
      data-testid="cshares-user-agent"
      data-field="user_agent"
    />
  );
}

const badUserAgent = (tr: Tr) =>
  tr("cshares_bad_user_agent", undefined, "User-Agent may use only printable ASCII characters (no line breaks) and at most 256 characters.");

/** Why the form cannot be sent yet, or null. */
export function formProblem(f: ShareForm, protocols: ConsoleShareProto[] | null, tr: Tr): string | null {
  if (f.proto !== "smb" && !protocols?.includes(f.proto)) return oldHelperText(tr);
  if (Number.isNaN(portOf(f))) return tr("cshares_bad_port", undefined, "The port is a number from 1 to 65535.");
  if (isWebdavShareProto(f.proto) && userAgentProblem(f.userAgent)) return badUserAgent(tr);
  return null;
}

const oldHelperText = (tr: Tr) => tr("cshares_old_helper", undefined, "Update the helper on this PS5 to add FTP or WebDAV servers.");
const keyErrorText = (tr: Tr) =>
  tr("cshares_err_key", undefined, "The PS5 cannot use that key. Use an ed25519 or RSA (2048 to 4096 bits) private key without a passphrase.");

/** A refusal as one line. */
export function shareErrorText(e: unknown, tr: Tr, proto?: ConsoleShareProto): string {
  const reason = e instanceof ConsoleShareError ? e.reason : "";
  switch (reason) {
    case "smb_auth":
      if (e instanceof Error && /\bkey_(passphrase|format|type|rsa_size)\b/.test(e.message)) return keyErrorText(tr);
      return tr("cshares_err_auth", undefined, "The server refused that user name or password.");
    case "bad_key":
      return keyErrorText(tr);
    case "smb_unreachable":
    case "smb_timeout":
      return tr("cshares_err_unreachable", undefined, "The PS5 could not reach that server.");
    case "smb_no_share":
      return tr(
        "cshares_err_no_share",
        undefined,
        "The server has no share of that name. The share is the first folder name only (for example Media in \\\\nas\\Media\\Games); folders inside it go in Start folder.",
      );
    case "not_found":
    case "not_dir":
      return tr("cshares_err_folder", undefined, "That folder is not on the share.");
    case "shares_full":
      return tr("cshares_err_full", undefined, "This PS5 already keeps 16 servers of this kind. Remove one first.");
    case "bad_host":
      return tr("cshares_err_host", undefined, "That server address is not valid.");
    case "bad_user_agent":
      return badUserAgent(tr);
    case "tls_failed":
      return tr("cshares_err_tls", undefined, "The PS5 could not make a secure connection to that server. It needs a server that allows TLS 1.2.");
    case "bad_proto":
      return oldHelperText(tr);
    case "smb_not_supported":
      return tr("cshares_err_not_supported", undefined, "The server does not support what the PS5 needs (for example reading part of a file).");
    case "host_key_changed":
      // An SFTP server has a key, not a certificate.
      if (proto === "sftp") {
        return tr("cshares_err_ssh_key_changed", undefined, "The server's key changed. Choose Edit on this server to check it and trust the new one.");
      }
      return tr("cshares_err_key_changed", undefined, "The server's certificate changed. Edit the server here to check it and trust the new one.");
    default:
      return e instanceof Error ? e.message : String(e);
  }
}

/** The certificate a server showed the console, and whether it replaces a trusted one. */
interface KeyAsk extends ConsoleHostKey {
  changed: boolean;
}

/** The certificate question a failed save asks, or null. */
export function keyAskOf(e: unknown): KeyAsk | null {
  if (!(e instanceof ConsoleShareError) || !e.hostKey) return null;
  if (e.reason !== "host_key_unknown" && e.reason !== "host_key_changed") return null;
  return { ...e.hostKey, changed: e.reason === "host_key_changed" };
}

/** The trust question's words: an SFTP server has a key, the others a certificate. */
export function keyAskWords(changed: boolean, proto: ConsoleShareProto, tr: Tr): { body: string; button: string } {
  if (!changed) {
    return {
      body: tr("conn_host_key_new", undefined, "First connection to this server. Its key fingerprint is:"),
      button: tr("cshares_trust", undefined, "Trust and save"),
    };
  }
  if (proto === "sftp") {
    return {
      body: tr(
        "cshares_ssh_key_changed",
        undefined,
        "The server shows a different key than the one trusted before. This happens when the server is set up again, but it can also mean that another device answers in its place. Trust the new one only if you expected the change.",
      ),
      button: tr("cshares_ssh_trust_new", undefined, "Trust the new key"),
    };
  }
  return {
    body: tr(
      "cshares_key_changed",
      undefined,
      "The server shows a different certificate than the one trusted before. This happens when its certificate is renewed, but it can also mean that another device answers in its place. Trust the new one only if you expected the change.",
    ),
    button: tr("cshares_trust_new", undefined, "Trust the new certificate"),
  };
}

export function ConsoleShares({ pcServers }: { pcServers: Connection[] }) {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const up = useConnectionStore((s) => s.payloadStatus === "up");
  const { confirm, dialog } = useConfirm();
  /** null = not read yet; "unsupported" = an older helper. */
  const [shares, setShares] = useState<ConsoleShare[] | "unsupported" | null>(null);
  /** The kinds the helper can save; null: SMB only (an older helper). */
  const [protocols, setProtocols] = useState<ConsoleShareProto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<ShareForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [keyAsk, setKeyAsk] = useState<KeyAsk | null>(null);
  // The console this card shows now. An answer from a console the user has
  // since moved away from must not land under the next one's card.
  const hostRef = useRef(host);
  useEffect(() => {
    hostRef.current = host;
  }, [host]);

  const load = useCallback(async () => {
    if (!host || !up) return;
    const asked = host;
    setError(null);
    try {
      const v = await listConsoleSharesInfo(asked);
      if (hostRef.current !== asked) return;
      setShares(v ? v.shares : "unsupported");
      setProtocols(v ? v.protocols : null);
    } catch (e) {
      if (hostRef.current !== asked) return;
      setError(shareErrorText(e, tr));
    }
  }, [host, up, tr]);

  // Another console only: a helper that missed one status check, or a look at another screen
  // (the password is in a password manager, say), must not throw away a form being filled in.
  useOnChange(host, () => {
    setShares(null);
    setForm(null);
  });
  useEffect(() => {
    void load();
  }, [load]);

  const open = (f: ShareForm) => {
    setForm(f);
    setKeyAsk(null);
    setFormError(f.proto !== "smb" && !protocols?.includes(f.proto) ? oldHelperText(tr) : null);
  };

  const onSave = async (trusted?: string) => {
    if (!form || !host) return;
    const why = formProblem(form, protocols, tr);
    if (why) {
      setFormError(why);
      return;
    }
    const asked = host;
    setBusy(true);
    setFormError(null);
    setKeyAsk(null);
    const sent = trusted ? { ...form, host_key: trusted } : form;
    try {
      await saveConsoleShare(asked, shareInput(sent, protocols));
      // Saved on that console; the form now belongs to another one's card.
      if (hostRef.current !== asked) return;
      setForm(null);
      await load();
    } catch (e) {
      if (hostRef.current !== asked) return;
      const ask = keyAskOf(e);
      if (ask) setKeyAsk(ask);
      else setFormError(shareErrorText(e, tr, sent.proto));
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async (s: ConsoleShare) => {
    if (!host) return;
    const ok = await confirm({
      title: tr("cshares_delete_title", { name: s.name }, `Remove ${s.name} from the PS5?`),
      message: tr("cshares_delete_body", undefined, "Minion stops showing it. Nothing on the server changes."),
      confirmLabel: tr("conn_delete", undefined, "Remove"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await removeConsoleShare(host, s.id);
      await load();
    } catch (e) {
      setError(shareErrorText(e, tr));
    }
  };

  // Every server of a kind the console can keep (an older helper: SMB, and the others say why not).
  const copyable = pcServers.filter((c) => consoleProtoOf(c) !== null);
  const list = Array.isArray(shares) ? shares : [];
  const set = (p: Partial<ShareForm>) => {
    setForm((f) => (f ? { ...f, ...p } : f));
    setKeyAsk(null);
  };
  /** The kinds the form offers: one saved keeps its kind. */
  const kinds: ConsoleShareProto[] = form?.id ? [form.proto] : CONSOLE_SHARE_PROTOS.filter((p) => p === "smb" || protocols?.includes(p));

  const address = (s: ConsoleShare) => {
    const port = s.port && s.port !== PROTO_PORT[s.proto] ? `:${s.port}` : "";
    if (s.proto === "smb") return `${s.host}${port} / ${s.share}${s.start_path ? ` / ${s.start_path}` : ""}`;
    const scheme = s.proto === "webdav" ? "http" : s.proto === "webdavs" ? "https" : s.proto;
    const rel = [s.base, s.start_path].join("/").split("/").filter(Boolean).join("/");
    return `${scheme}://${bracketed(s.host)}${port}/${rel}`;
  };

  let body;
  if (!host || !up) {
    body = <p className="text-xs text-[var(--color-muted)]">{tr("cshares_need_ps5", undefined, "Connect to a PS5 to see its servers.")}</p>;
  } else if (shares === "unsupported") {
    body = (
      <p className="text-xs text-[var(--color-muted)]">
        {tr("cshares_unsupported", undefined, "Update the helper on this PS5 to manage its shares from here.")}
      </p>
    );
  } else {
    body = (
      <div className="space-y-3">
        {error ? <p className="text-xs text-[var(--color-bad)]">{error}</p> : null}
        {shares !== null && list.length === 0 ? (
          <p className="text-xs text-[var(--color-muted)]">{tr("cshares_none", undefined, "No servers on this PS5 yet.")}</p>
        ) : null}
        {list.length ? (
          <ul className="space-y-1">
            {list.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1 basis-[12rem]">
                  <div className="truncate text-sm font-medium">{s.name}</div>
                  <div className="truncate text-xs text-[var(--color-muted)]">{address(s)}</div>
                </div>
                <Button variant="ghost" size="sm" onClick={() => open(formOfShare(s))}>
                  <Pencil size={14} />
                  {tr("conn_edit", undefined, "Edit")}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void onRemove(s)}>
                  <Trash2 size={14} />
                  {tr("conn_delete", undefined, "Remove")}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {copyable.length && !form ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-[var(--color-muted)]">{tr("cshares_copy_from", undefined, "Copy a server from this computer:")}</span>
            {copyable.map((c) => (
              <Button key={c.id} variant="secondary" size="sm" onClick={() => open(formOfConnection(c))}>
                {c.name}
              </Button>
            ))}
          </div>
        ) : null}
        {form ? (
          <div className="space-y-3 rounded border border-[var(--color-border)] p-3">
            <p className="text-sm font-medium">
              {form.id
                ? tr("cshares_edit_title", { name: form.name }, `Edit ${form.name} on the PS5`)
                : tr("cshares_add", undefined, "Add a server to the PS5")}
            </p>
            {form.fromPc ? (
              <p className="text-xs text-[var(--color-muted)]">
                {tr("cshares_copy_hint", undefined, "Type the password again: the PS5 keeps its own copy, encrypted.")}
              </p>
            ) : null}
            <SegmentedControl
              ariaLabel={tr("conn_protocol", undefined, "Protocol")}
              segments={kinds.map((p) => ({ value: p, label: PROTO_LABEL[p] }))}
              value={form.proto}
              onChange={(p) => {
                const proto = p as ConsoleShareProto;
                // A User-Agent belongs to WebDAV only: switching away drops it (not kept for later).
                setForm((f) => (f ? switchShareProto(f, proto) : f));
              }}
            />
            {!protocols && !form.id ? <p className="text-xs text-[var(--color-muted)]">{oldHelperText(tr)}</p> : null}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Input label={tr("conn_name", undefined, "Name")} value={form.name} onChange={(e) => set({ name: e.target.value })} />
              <Input
                label={tr("conn_host", undefined, "Server address")}
                value={form.server}
                placeholder={form.proto === "smb" ? "192.168.1.20" : form.proto.startsWith("webdav") ? "https://nas:5006/remote.php/dav/files/me" : "192.168.1.20"}
                onChange={(e) => set({ server: e.target.value })}
              />
              {form.proto === "smb" ? (
                <Input label={tr("conn_share", undefined, "Share")} value={form.share} onChange={(e) => set({ share: e.target.value })} />
              ) : (
                <Input
                  label={tr("conn_port", undefined, "Port")}
                  inputMode="numeric"
                  value={form.port}
                  placeholder={String(PROTO_PORT[form.proto])}
                  onChange={(e) => set({ port: e.target.value })}
                />
              )}
              <Input
                label={tr("conn_start_path", undefined, "Start folder (optional)")}
                value={form.start_path}
                onChange={(e) => set({ start_path: e.target.value })}
              />
              <Input label={tr("conn_user", undefined, "User")} value={form.user} onChange={(e) => set({ user: e.target.value })} />
              <Input
                label={tr("conn_password", undefined, "Password")}
                type="password"
                autoComplete="off"
                value={form.password}
                placeholder={form.id ? tr("conn_password_kept", undefined, "Saved — leave empty to keep it") : ""}
                onChange={(e) => set({ password: e.target.value })}
              />
              {form.proto === "sftp" ? (
                <label className="flex flex-col gap-1 text-xs md:col-span-2">
                  <span>{tr("conn_key_file", undefined, "Key file")}</span>
                  <textarea
                    className="min-h-[4.5rem] rounded-[var(--radius-input)] border border-[var(--glass-edge)] bg-transparent p-2 font-mono text-xs"
                    value={form.ssh_key}
                    spellCheck={false}
                    autoComplete="off"
                    data-field="ssh_key"
                    placeholder={tr(
                      "cshares_ssh_key_hint",
                      undefined,
                      "Paste a private key (ed25519 or RSA, no passphrase). The PS5 keeps it encrypted. Leave empty to keep the saved one.",
                    )}
                    onChange={(e) => set({ ssh_key: e.target.value })}
                  />
                </label>
              ) : null}
              {form.proto === "smb" ? (
                <Input
                  label={tr("cshares_domain", undefined, "Domain (optional)")}
                  value={form.domain}
                  onChange={(e) => set({ domain: e.target.value })}
                />
              ) : null}
            </div>
            <ShareUserAgentField form={form} tr={tr} set={set} />
            {isFtp(form.proto) ? (
              <Toggle
                checked={form.from_root}
                onChange={(v) => set({ from_root: v })}
                label={tr("cshares_from_root", undefined, "Paths from the server's top folder")}
                hint={tr(
                  "cshares_from_root_hint",
                  undefined,
                  "Off: the start folder is inside the folder the server signs you in to.",
                )}
              />
            ) : null}
            {isClearText(form.proto) ? (
              <p className="flex items-start gap-2 text-xs text-[var(--color-warn)]">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                {tr("cshares_clear_text", undefined, "Not encrypted: the password is sent as plain text.")}
              </p>
            ) : null}
            {keyAsk ? (
              <div className="space-y-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] p-2 text-xs" role="alert">
                <p className="flex items-start gap-2">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--color-warn)]" />
                  <span>
                    {keyAskWords(keyAsk.changed, form.proto, tr).body}
                  </span>
                </p>
                {keyAsk.changed && (form.host_key || list.find((s) => s.id === form.id)?.host_key) ? (
                  <p>
                    {tr("cshares_key_old", undefined, "Trusted before:")} <code className="break-all font-mono">{form.host_key || list.find((s) => s.id === form.id)?.host_key}</code>
                  </p>
                ) : null}
                <p>
                  {keyAsk.changed ? `${tr("cshares_key_new", undefined, "Now:")} ` : null}
                  <code className="break-all font-mono">{keyAsk.fingerprint}</code>
                </p>
                {keyAsk.subject ? <p>{tr("cshares_key_subject", { name: keyAsk.subject }, `Issued to: ${keyAsk.subject}`)}</p> : null}
                {keyAsk.issuer ? <p>{tr("cshares_key_issuer", { name: keyAsk.issuer }, `Issued by: ${keyAsk.issuer}`)}</p> : null}
                {keyAsk.not_after ? (
                  <p>
                    {tr(
                      "cshares_key_expires",
                      { date: new Date(keyAsk.not_after * 1000).toLocaleDateString() },
                      `Valid until: ${new Date(keyAsk.not_after * 1000).toLocaleDateString()}`,
                    )}
                  </p>
                ) : null}
                <Button variant={keyAsk.changed ? "danger" : "secondary"} size="sm" disabled={busy} onClick={() => void onSave(keyAsk.fingerprint)}>
                  {keyAskWords(keyAsk.changed, form.proto, tr).button}
                </Button>
              </div>
            ) : null}
            {formError ? <p className="text-xs text-[var(--color-bad)]">{formError}</p> : null}
            <div className="flex gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={busy || !form.server.trim() || (form.proto === "smb" && !form.share.trim())}
                onClick={() => void onSave()}
              >
                {busy ? tr("cshares_saving", undefined, "The PS5 is signing in…") : tr("cshares_save", undefined, "Sign in and save")}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setForm(null)}>
                {tr("cancel", undefined, "Cancel")}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <Card
      className="mt-6"
      title={tr("cshares_title", undefined, "Servers on the PS5")}
      right={
        host && up && shares !== "unsupported" ? (
          <div className="flex flex-wrap justify-end gap-1">
            <Button variant="ghost" size="sm" onClick={() => void load()}>
              <RefreshCw size={14} />
              {tr("refresh", undefined, "Refresh")}
            </Button>
            <Button variant="secondary" size="sm" disabled={!!form} onClick={() => open(emptyShareForm())}>
              <Plus size={14} />
              {tr("cshares_add", undefined, "Add a server to the PS5")}
            </Button>
          </div>
        ) : undefined
      }
    >
      {dialog}
      <p className="mb-3 flex items-start gap-2 text-xs text-[var(--color-muted)]">
        <HardDrive size={14} className="mt-0.5 shrink-0" />
        {tr(
          "cshares_desc",
          undefined,
          "PS5Upload Minion on the console uses these: it browses them in Files, and its Library shows the games on them, to install or copy from the TV. They are kept on the PS5.",
        )}
      </p>
      {body}
    </Card>
  );
}
