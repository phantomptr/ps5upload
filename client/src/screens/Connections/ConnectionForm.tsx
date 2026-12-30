// The add/edit form for a saved server. Pure: the screen owns the state and the engine calls.

import { useState } from "react";
import { AlertTriangle, ChevronRight, KeyRound, ShieldAlert, XCircle } from "lucide-react";

import { Button, Input, SegmentedControl, Toggle } from "../../components";
import type { CloudService, Connection, ConnectionInput, Protocol, SecretInput, TestResult } from "../../api/remote";
import {
  isCloud,
  placeById,
  placeName,
  placeOf,
  startProtocol,
  type Place,
  type PlaceId,
} from "../../lib/places";
import { remoteErrorText } from "../../lib/remoteErrors";
import { DEFAULT_USER_AGENT } from "../../lib/userAgent";
import { useTr } from "../../state/lang";

export interface FormValue {
  /** What the person picked in Add; an edit works it out from what is saved. */
  place: PlaceId;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  share: string;
  guest: boolean;
  user: string;
  authKind: "password" | "key";
  password: string;
  keyPem: string;
  keyName: string;
  keyPassphrase: string;
  startPath: string;
  /** SFTP/FTP: browse the whole server (paths from its "/"), not just the sign-in folder. */
  fromRoot: boolean;
  /** WebDAV over HTTPS: accept a self-signed certificate. */
  insecureTls: boolean;
  /** WebDAV: User-Agent for this connection; blank uses the default. */
  userAgent: string;
  /** Cloud drives with a key of two parts. */
  clientSecret: string;
}

export const DEFAULT_PORT: Record<Protocol, number> = {
  smb: 445,
  ftp: 21,
  ftps: 21,
  sftp: 22,
  webdav: 80,
  webdavs: 443,
  nfs: 2049,
  gdrive: 443,
  onedrive: 443,
  baidu: 443,
  dropbox: 443,
};

/** The protocols whose paths can start at the server's "/" or at the sign-in folder. */
export function hasServerRoot(p: Protocol): boolean {
  return p === "sftp" || p === "ftp" || p === "ftps";
}

/** Both WebDAV flavours. */
export function isWebdav(p: Protocol): boolean {
  return p === "webdav" || p === "webdavs";
}

export function emptyForm(): FormValue {
  return {
    place: "nas",
    name: "",
    protocol: "smb",
    host: "",
    port: 445,
    share: "",
    guest: false,
    user: "",
    authKind: "password",
    password: "",
    keyPem: "",
    keyName: "",
    keyPassphrase: "",
    startPath: "",
    fromRoot: true,
    insecureTls: false,
    userAgent: "",
    clientSecret: "",
  };
}

/** The empty form of a place, with what it presets. */
export function formForPlace(p: Place): FormValue {
  return { ...emptyForm(), place: p.id, protocol: startProtocol(p), port: p.port, startPath: p.startPath ?? "" };
}

/** A saved connection as the edit form, including its per-connection WebDAV User-Agent. */
export function formOf(c: Connection): FormValue {
  return {
    ...emptyForm(),
    place: placeOf(c).id,
    name: c.name,
    protocol: c.protocol,
    host: c.host,
    port: c.port || DEFAULT_PORT[c.protocol],
    share: c.share,
    guest: !c.user,
    user: c.user,
    startPath: c.start_path,
    fromRoot: !!c.from_root,
    insecureTls: !!c.insecure_tls,
    userAgent: isWebdav(c.protocol) ? (c.user_agent ?? "") : "",
  };
}

/** A new protocol brings its default port, unless the user had typed their own. */
export function switchProtocol(v: FormValue, protocol: Protocol): FormValue {
  const port = v.port === DEFAULT_PORT[v.protocol] ? DEFAULT_PORT[protocol] : v.port;
  const next = { ...v, protocol, port, authKind: protocol === "sftp" ? v.authKind : ("password" as const) };
  // NFS's user is a user and group ID and its share an export: neither carries over.
  return (protocol === "nfs") !== (v.protocol === "nfs")
    ? { ...next, user: "", share: "", password: "", guest: false }
    : next;
}

const SMB_SCHEME = /^(smb|cifs):\/\//i;

function pathSegs(s: string): string[] {
  return s
    .split(/[/\\]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * SMB: a whole address pasted into Server or Share (`\\\\nas\\Media\\Games`,
 * `smb://nas/Media/Games`) or a share typed with folders after it (`Media/Games/PS5`) is split
 * the way the server needs it: the server alone in Server, the share's own name in Share (the
 * first folder name only), and the folders inside it in front of Start folder. A port typed
 * after the server (`nas:4455`) moves to Port.
 */
export function tidySmbAddress(v: FormValue): FormValue {
  if (v.protocol !== "smb") return v;
  const hostSegs = pathSegs(v.host.trim().replace(SMB_SCHEME, ""));
  let host = hostSegs[0] ?? "";
  let shareSegs = pathSegs(v.share.trim().replace(SMB_SCHEME, ""));
  const shareIsAddress = SMB_SCHEME.test(v.share.trim()) || /^(\\\\|\/\/)/.test(v.share.trim());
  if (shareIsAddress && shareSegs.length >= 2) {
    const server = shareSegs.shift()!;
    if (!host) host = server;
  }
  if (shareSegs.length === 0) shareSegs = hostSegs.slice(1);
  let port = v.port;
  const hp = /^([^:[\]]+):(\d{1,5})$/.exec(host);
  if (hp && Number(hp[2]) > 0 && Number(hp[2]) <= 65535) {
    host = hp[1];
    port = Number(hp[2]);
  }
  const share = shareSegs[0] ?? "";
  const inner = shareSegs.slice(1);
  const startPath = inner.length ? `/${[...inner, ...pathSegs(v.startPath)].join("/")}` : v.startPath;
  if (host === v.host && share === v.share && startPath === v.startPath && port === v.port) return v;
  // Nothing recognisable typed yet: leave the fields as they are.
  if (!host) return v;
  return { ...v, host, share, startPath, port };
}

/** `scheme://user@host:port/path`: the user, the server, its port and the folder. */
const WEB_ADDRESS = /^([a-z][a-z0-9+.-]*):\/\/(?:([^/@:]*)(?::[^/@]*)?@)?(\[[^\]]+\]|[^/:?#]+)(?::(\d{1,5}))?(\/[^?#]*)?/i;
/** `host:port/path` typed without a scheme. */
const BARE_ADDRESS = /^(\[[^\]]+\]|[^:/\s?#@]+)(?::(\d{1,5}))?(\/[^?#]*)?$/;
const NEXTCLOUD_FILES = "/remote.php/dav/files/";

/** A pasted folder as the server names it: in an address a space is `%20`. */
function plainPath(path: string): string {
  const p = path.replace(/\/+$/, "");
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** A whole address typed or pasted into Server (`https://cloud.example.com:8443/dav`,
 *  `nas.local:8080/files`) put where each part belongs: the server alone, its port, encryption, the
 *  user, and the folder in Start folder. */
export function tidyAddress(v: FormValue): FormValue {
  if (v.protocol === "smb") return tidySmbAddress(v);
  if (v.protocol === "nfs" || isCloud(v.protocol)) return v;
  const typed = v.host.trim();
  const url = WEB_ADDRESS.exec(typed);
  const bare = url ? null : BARE_ADDRESS.exec(typed);
  const m = url
    ? { user: url[2], host: url[3], port: url[4], path: url[5] }
    : bare
      ? { user: undefined, host: bare[1], port: bare[2], path: bare[3] }
      : null;
  // A plain server name is left as it is.
  if (!m || (!url && !m.port && m.path === undefined)) return v;
  let place = v.place;
  let protocol = v.protocol;
  let known = false;
  if (url) {
    const scheme = url[1].toLowerCase();
    const web = isWebdav(v.protocol);
    const ftp = v.protocol === "ftp" || v.protocol === "ftps";
    known = true;
    if (scheme === "sftp" && (ftp || v.protocol === "sftp")) {
      place = "sftp";
      protocol = "sftp";
    } else if (web && (scheme === "http" || scheme === "dav")) protocol = "webdav";
    else if (web && (scheme === "https" || scheme === "davs")) protocol = "webdavs";
    else if (ftp && scheme === "ftp") protocol = "ftp";
    else if (ftp && scheme === "ftps") protocol = "ftps";
    // Any other scheme says nothing this place can use: only the address is taken.
    else known = false;
  }
  const n = Number(m.port);
  const port = n > 0 && n <= 65535 ? n : known ? DEFAULT_PORT[protocol] : v.port;
  let startPath = v.startPath;
  if (m.path !== undefined) {
    const path = plainPath(m.path);
    if (v.place === "nextcloud") {
      // The address of its web page (its files are under remote.php), or of the files' own folder.
      if (/\/remote\.php\/dav\/files$/.test(path)) startPath = `${path}/`;
      else if (path.includes("/remote.php/")) startPath = path;
      else startPath = path.replace(/\/(index\.php|apps|login)(\/.*)?$/, "") + NEXTCLOUD_FILES;
    } else if (path) startPath = path;
  }
  const user = !v.user.trim() && m.user ? plainPath(m.user) : v.user;
  return {
    ...v,
    place,
    host: m.host.replace(/^\[|\]$/g, ""),
    protocol,
    port,
    startPath,
    user,
    guest: user !== v.user ? false : v.guest,
    authKind: protocol === "sftp" ? v.authKind : "password",
  };
}

/** The form as the engine takes it. An empty secret on an edit keeps the saved one. `autoName`: what
 *  a connection without a name is called (its server, unless told otherwise). */
export function toRequest(form: FormValue, autoName?: string): { connection: ConnectionInput; secret: SecretInput } {
  const v = tidyAddress(form);
  const name = v.name.trim() || autoName || v.host.trim();
  if (isCloud(v.protocol)) {
    const id = v.clientSecret.trim();
    return {
      connection: {
        name,
        protocol: v.protocol,
        host: "",
        port: v.port,
        share: v.share.trim(),
        user: v.user.trim(),
        start_path: v.startPath.trim(),
      },
      secret: id ? { client_secret: id } : {},
    };
  }
  // Nextcloud's files are under the user's own name.
  const startPath =
    v.place === "nextcloud" && /\/files\/$/.test(v.startPath) && v.user.trim() && !v.guest
      ? v.startPath + v.user.trim()
      : v.startPath;
  const connection: ConnectionInput = {
    name,
    protocol: v.protocol,
    host: v.host.trim(),
    port: v.port,
    share: v.protocol === "smb" || v.protocol === "nfs" ? v.share.trim() : "",
    user: v.guest && v.protocol !== "nfs" ? "" : v.user.trim(),
    start_path: startPath.trim(),
    from_root: hasServerRoot(v.protocol) && v.fromRoot,
    insecure_tls: v.protocol === "webdavs" && v.insecureTls,
    ...(isWebdav(v.protocol) ? { user_agent: v.userAgent.trim() } : {}),
  };
  const secret: SecretInput = {};
  if (!v.guest && v.protocol !== "nfs") {
    if (v.protocol === "sftp" && v.authKind === "key") {
      if (v.keyPem) secret.key_pem = v.keyPem;
      if (v.keyPassphrase) secret.key_passphrase = v.keyPassphrase;
    } else if (v.password) {
      secret.password = v.password;
    }
  }
  return { connection, secret };
}

export interface ConnectionFormProps {
  value: FormValue;
  onChange: (v: FormValue) => void;
  shares: string[];
  testResult: TestResult | null;
  busy: boolean;
  /** Editing a connection whose password or key is already saved. */
  hasSavedSecret: boolean;
  /** Editing a cloud drive: the client ID its saved secret and sign-in belong to. */
  savedUser?: string | null;
  /** Editing: whether the saved connection browses the whole server (null for a new one). */
  savedFromRoot?: boolean | null;
  /** The cloud drive this form is for, as the engine describes it. */
  service?: CloudService | null;
  /** Tries it, and saves it when that worked. */
  onConnect: () => void;
  /** Saves it although the try failed (a NAS that is off right now). */
  onSave: () => void;
  onCancel: () => void;
  onAcceptHostKey: (fingerprint: string) => void;
  onPickKeyFile: () => void;
  onListShares: () => void;
  /** Opens the step-by-step guide to a cloud drive's key. */
  onGuide?: () => void;
}

/** As Baidu's own page names the two parts of a key. */
const BAIDU_ID = "AppKey";
const BAIDU_SECRET = "SecretKey";

/** Something under More options is not as the place presets it. */
function optionsChanged(v: FormValue): boolean {
  const place = placeById(v.place);
  const port = v.protocol === startProtocol(place) ? place.port : DEFAULT_PORT[v.protocol];
  return (
    v.port !== port ||
    v.insecureTls ||
    !!v.userAgent ||
    (hasServerRoot(v.protocol) && !v.fromRoot) ||
    (!!v.startPath && v.startPath !== place.startPath && v.place !== "nextcloud")
  );
}

export function ConnectionFormView(p: ConnectionFormProps) {
  const tr = useTr();
  const v = p.value;
  const set = (patch: Partial<FormValue>) => p.onChange({ ...v, ...patch });
  const failed = p.testResult && !p.testResult.ok ? p.testResult : null;
  const [opened, setOpened] = useState<boolean | null>(null);
  const place = placeById(v.place);
  const cloud = isCloud(v.protocol);
  const guestLabel =
    v.protocol === "smb"
      ? tr("conn_guest", undefined, "Guest (no user or password)")
      : isWebdav(v.protocol)
        ? tr("conn_no_signin", undefined, "No sign-in (public share)")
        : tr("conn_anonymous", undefined, "Anonymous (no user or password)");
  const tidy = tidyAddress(v);
  // Tidied when the field is left, so the user sees where each part went.
  const tidyOnBlur = () => {
    if (tidy !== v) p.onChange(tidy);
  };
  // A cloud drive's secret belongs to its client ID: with another ID typed, the saved one is another
  // app's, and the engine drops it.
  const secretKept = p.hasSavedSecret && (p.savedUser == null || v.user.trim() === p.savedUser);
  const canConnect = cloud
    ? (p.service?.key === "none" || !!v.user.trim()) &&
      (p.service?.key !== "id_and_secret" || !!v.clientSecret.trim() || secretKept) &&
      (!p.service?.app_folder || !!v.share.trim())
    : !!tidy.host.trim() && (v.protocol !== "smb" || !!tidy.share.trim());
  // The server has no share by that name: said in the user's language, naming the share tried.
  const noShare =
    failed && v.protocol === "smb" && /bad_network_name|no share named/i.test(failed.error)
      ? (/No share named '([^']*)'/.exec(failed.error)?.[1] ?? tidy.share) || "?"
      : null;
  const said = failed
    ? noShare
      ? tr(
          "conn_smb_no_share",
          { share: noShare },
          `No share named '${noShare}' on this server. The share is the first folder name only (for example Media in \\\\nas\\Media\\Games); folders inside it go in Start folder. List shares shows the names this server offers.`,
        )
      : remoteErrorText(failed, tr)
    : null;
  const showOptions = opened ?? (optionsChanged(v) || p.savedFromRoot === false);
  const autoName = tidy.host.trim() || placeName(v.place, tr);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canConnect && !p.busy) p.onConnect();
      }}
    >
      {cloud && p.service && p.service.key !== "none" && (
        <div className="space-y-3">
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "cloud_own_key",
              { service: placeName(v.place, tr) },
              "{service} needs a free key of your own. You make it once, in a few minutes.",
            )}{" "}
            {p.onGuide && (
              <button type="button" className="text-[var(--color-accent)] hover:underline" onClick={p.onGuide}>
                {tr("cloud_guide", undefined, "Show me how")}
              </button>
            )}
          </p>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Input
              label={v.protocol === "baidu" ? BAIDU_ID : tr("cloud_client_id", undefined, "Client ID")}
              value={v.user}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => set({ user: e.target.value })}
            />
            {p.service.key === "id_and_secret" && (
              <Input
                label={v.protocol === "baidu" ? BAIDU_SECRET : tr("cloud_client_secret", undefined, "Client secret")}
                type="password"
                autoComplete="off"
                value={v.clientSecret}
                placeholder={secretKept ? tr("conn_password_kept", undefined, "Saved — leave empty to keep it") : ""}
                onChange={(e) => set({ clientSecret: e.target.value })}
              />
            )}
            {p.service.app_folder && (
              <Input
                label={tr("cloud_app_name", undefined, "The app's name")}
                hint={tr(
                  "cloud_app_name_hint",
                  undefined,
                  "As you named it when you made the key. Only its own folder can be opened: put your games there.",
                )}
                value={v.share}
                autoComplete="off"
                onChange={(e) => set({ share: e.target.value })}
              />
            )}
          </div>
        </div>
      )}

      {!cloud && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Input
            label={tr("conn_host", undefined, "Server address")}
            value={v.host}
            placeholder={v.place === "nextcloud" ? "https://cloud.example.com" : "192.168.1.20"}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => set({ host: e.target.value })}
            onBlur={tidyOnBlur}
          />
          {v.protocol === "nfs" && (
            <Input
              label={tr("conn_nfs_export", undefined, "Export (empty: all of them)")}
              value={v.share}
              placeholder="/volume1/games"
              onChange={(e) => set({ share: e.target.value })}
            />
          )}
          {v.protocol === "smb" && (
            <div>
              <Input
                label={tr("conn_share", undefined, "Share")}
                value={v.share}
                list="conn-shares"
                placeholder={tr("conn_share_placeholder", undefined, "games")}
                onChange={(e) => set({ share: e.target.value })}
                onBlur={tidyOnBlur}
                rightSlot={
                  <button
                    type="button"
                    className="text-xs text-[var(--color-accent)] hover:underline"
                    onClick={p.onListShares}
                  >
                    {tr("conn_list_shares", undefined, "List shares")}
                  </button>
                }
              />
              <datalist id="conn-shares">
                {p.shares.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </div>
          )}
        </div>
      )}

      {!cloud && v.protocol !== "sftp" && v.protocol !== "nfs" && (
        <Toggle checked={v.guest} onChange={(guest) => set({ guest })} label={guestLabel} />
      )}

      {v.protocol === "nfs" && (
        <Input
          label={tr("conn_nfs_ids", undefined, "User and group ID")}
          value={v.user}
          placeholder="1000:1000"
          autoComplete="off"
          hint={tr(
            "conn_nfs_ids_hint",
            undefined,
            'NFS has no passwords: the server trusts these IDs, and the export decides who may connect. Exports marked "secure" also need a port only an administrator can open, so mark yours "insecure" if it refuses this computer.',
          )}
          onChange={(e) => set({ user: e.target.value })}
        />
      )}

      {!cloud && !v.guest && v.protocol !== "nfs" && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Input
            label={tr("conn_user", undefined, "User")}
            value={v.user}
            autoComplete="off"
            onChange={(e) => set({ user: e.target.value })}
          />
          {v.protocol === "sftp" && (
            <SegmentedControl
              ariaLabel={tr("conn_auth", undefined, "Sign in with")}
              segments={[
                { value: "password", label: tr("conn_password", undefined, "Password") },
                { value: "key", label: tr("conn_key_file", undefined, "Key file") },
              ]}
              value={v.authKind}
              onChange={(k) => set({ authKind: k as FormValue["authKind"] })}
            />
          )}
          {v.protocol === "sftp" && v.authKind === "key" ? (
            <div className="space-y-2">
              <Button variant="secondary" size="sm" onClick={p.onPickKeyFile}>
                <KeyRound size={14} />
                {v.keyName || tr("conn_choose_key", undefined, "Choose a key file…")}
              </Button>
              <Input
                label={tr("conn_key_passphrase", undefined, "Key passphrase (optional)")}
                type="password"
                autoComplete="off"
                value={v.keyPassphrase}
                onChange={(e) => set({ keyPassphrase: e.target.value })}
              />
            </div>
          ) : (
            <Input
              label={tr("conn_password", undefined, "Password")}
              type="password"
              autoComplete="off"
              value={v.password}
              placeholder={
                p.hasSavedSecret ? tr("conn_password_kept", undefined, "Saved — leave empty to keep it") : ""
              }
              onChange={(e) => set({ password: e.target.value })}
            />
          )}
        </div>
      )}

      {!cloud && place.secure && place.secure !== place.protocol && (
        <Toggle
          checked={v.protocol === place.secure}
          onChange={(on) => p.onChange(switchProtocol(v, on ? place.secure! : place.protocol))}
          label={tr("conn_encrypted", undefined, "Encrypted connection")}
          hint={v.protocol === "ftps" ? "FTPS" : v.protocol === "webdavs" ? "HTTPS" : undefined}
        />
      )}
      {(v.protocol === "ftp" || v.protocol === "webdav") && (
        <p className="flex items-start gap-2 text-xs text-[var(--color-warn)]">
          <ShieldAlert size={14} className="mt-0.5 shrink-0" />
          {tr("conn_unencrypted", undefined, "Unencrypted: use this on your own network only.")}
        </p>
      )}

      <Input
        label={tr("conn_name_optional", undefined, "Name (optional)")}
        value={v.name}
        placeholder={autoName}
        onChange={(e) => set({ name: e.target.value })}
      />

      <div>
        <button
          type="button"
          className="flex min-h-9 items-center gap-1 text-sm font-medium text-[var(--color-muted)] hover:text-[var(--color-text)]"
          aria-expanded={showOptions}
          onClick={() => setOpened(!showOptions)}
          data-testid="conn-more"
        >
          <ChevronRight
            size={16}
            className={`transition-transform rtl:-scale-x-100 ${showOptions ? "rotate-90 rtl:-rotate-90" : ""}`}
          />
          {tr("conn_more", undefined, "More options")}
        </button>
        {showOptions && (
          <div className="mt-2 space-y-4 border-s-2 border-[var(--color-border)] ps-4">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {!cloud && (
                <Input
                  label={tr("conn_port", undefined, "Port")}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={65535}
                  value={v.port}
                  onChange={(e) => set({ port: parseInt(e.target.value, 10) || DEFAULT_PORT[v.protocol] })}
                />
              )}
              <Input
                label={tr("conn_start_path", undefined, "Start folder (optional)")}
                value={v.startPath}
                placeholder={
                  isWebdav(v.protocol)
                    ? "/remote.php/dav/files/USER"
                    : hasServerRoot(v.protocol) && v.fromRoot
                      ? "/mnt/games"
                      : "/games"
                }
                onChange={(e) => set({ startPath: e.target.value })}
                data-testid="conn-start-path"
              />
            </div>
            {isWebdav(v.protocol) && (
              <p className="text-xs text-[var(--color-muted)]">
                {tr(
                  "conn_webdav_root_hint",
                  undefined,
                  "Put the server's WebDAV root in Start folder: /remote.php/dav/files/USER for Nextcloud, /dav for Alist, / for rclone serve webdav. Sign-in is Basic authentication.",
                )}
              </p>
            )}
            {isWebdav(v.protocol) && (
              <Input
                label={tr("conn_user_agent", undefined, "User-Agent (optional)")}
                value={v.userAgent}
                placeholder={DEFAULT_USER_AGENT}
                autoComplete="off"
                spellCheck={false}
                hint={tr(
                  "conn_user_agent_hint",
                  undefined,
                  "Leave blank to use the default: ps5upload. Applies only to this WebDAV connection.",
                )}
                onChange={(e) => set({ userAgent: e.target.value })}
                data-testid="conn-user-agent"
              />
            )}

            {hasServerRoot(v.protocol) && (
              <div className="space-y-1" data-testid="conn-from-root">
                <Toggle
                  checked={v.fromRoot}
                  onChange={(fromRoot) => set({ fromRoot })}
                  label={tr("conn_from_root", undefined, "Browse the whole server")}
                  hint={
                    v.fromRoot
                      ? tr(
                          "conn_from_root_on",
                          undefined,
                          "Folders are the server's own paths, as an SSH or FTP client shows them (/home/you, /mnt/games): the start folder and browsing can be anywhere this account may read. With no start folder, it opens where the server signs you in.",
                        )
                      : tr(
                          "conn_from_root_off",
                          undefined,
                          "Only the folder the server signs you in to and what is inside it: / is that folder, and the start folder is inside it.",
                        )
                  }
                />
                {p.savedFromRoot === false && v.fromRoot && (
                  <p
                    className="flex items-start gap-1.5 text-xs text-[var(--color-warn)]"
                    data-testid="conn-from-root-relink"
                  >
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    {tr(
                      "conn_from_root_relink",
                      undefined,
                      "Games, favorites and links already saved from this server use the old paths: add them again after this change.",
                    )}
                  </p>
                )}
              </div>
            )}

            {v.protocol === "webdavs" && (
              <Toggle
                checked={v.insecureTls}
                onChange={(insecureTls) => set({ insecureTls })}
                label={tr("conn_insecure_tls", undefined, "Accept a self-signed certificate")}
                hint={tr(
                  "conn_insecure_tls_hint",
                  undefined,
                  "Only for a NAS on your own network whose certificate is self-signed. Anyone between this computer and the server could then read the connection.",
                )}
              />
            )}
          </div>
        )}
      </div>

      {failed && (
        <div className="space-y-1 text-sm" role="alert">
          <p className="flex items-start gap-2 text-[var(--color-bad)]">
            <XCircle size={16} className="mt-0.5 shrink-0" />
            {said ?? failed.error}
          </p>
          {failed.hint && !noShare && <p className="text-xs text-[var(--color-muted)]">{failed.hint}</p>}
          {said && !noShare && (
            <details className="text-xs text-[var(--color-muted)]">
              <summary className="cursor-pointer">{tr("conn_error_details", undefined, "Details")}</summary>
              <p className="mt-1 break-words" dir="ltr">
                {failed.error}
              </p>
            </details>
          )}
          {failed.host_key && (
            <div className="flex flex-wrap items-center gap-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] p-2 text-xs">
              <AlertTriangle size={14} className="text-[var(--color-warn)]" />
              <span className="min-w-0 flex-1 basis-[12rem]">
                {/changed/i.test(failed.error)
                  ? tr("conn_host_key_changed", undefined, "This server's key has changed since you last connected:")
                  : tr("conn_host_key_new", undefined, "First connection to this server. Its key fingerprint is:")}{" "}
                <code className="break-all font-mono">{failed.host_key}</code>
              </span>
              <Button variant="secondary" size="sm" onClick={() => p.onAcceptHostKey(failed.host_key!)}>
                {tr("conn_accept_key", undefined, "Accept")}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={p.onCancel}>
          {tr("cancel", undefined, "Cancel")}
        </Button>
        {failed && !failed.host_key && !cloud && (
          <Button type="button" variant="secondary" disabled={!canConnect || p.busy} onClick={p.onSave}>
            {tr("conn_save_anyway", undefined, "Save anyway")}
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          disabled={!canConnect || p.busy}
          loading={p.busy}
          data-testid="conn-connect"
        >
          {cloud ? tr("cloud_sign_in", undefined, "Sign in") : tr("conn_connect", undefined, "Connect")}
        </Button>
      </div>
    </form>
  );
}
