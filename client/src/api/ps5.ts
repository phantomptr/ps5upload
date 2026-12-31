// Tauri IPC wrappers — call the Rust-side `#[tauri::command]` handlers
// registered in `client/src-tauri/src/lib.rs`. Prefer this surface over
// `api/engine.ts` for desktop operations: no HTTP roundtrip, no CSP
// allowlisting, and host-local calls (folder inspection, ELF loader
// TCP send) stay in-process.

import type { CheatFileInfo } from "../lib/cheatFiles";
import type { LeaseHit } from "../lib/consoleLeases";
import { trStatic } from "../lib/trStatic";
import { BLOCKED_HERE, blockedHereText, connectionBlockedText } from "../lib/connectionBlocked";
import type { InstallWaiting, ReachFail } from "../lib/streamReach";
import { discardBody } from "../lib/discardBody";
import { notifyPathsGone } from "../lib/fsPathsGone";
import { requestStatusRecheck } from "../lib/statusRecheck";
import { formatBytes } from "../lib/format";
import {
  classifySession,
  reportIfNotPaired,
  type SessionState,
} from "../lib/consoleSession";
import { Channel } from "@tauri-apps/api/core";
import { getEngineUrl } from "../state/engine";
import { hostOf, PS5_LOADER_PORT } from "../lib/addr";
import { LOADER_NOT_CHECKED, loaderCheckHeld } from "../lib/helperSendGate";
import { kernelPatcherOf, rememberKernelSend } from "../lib/autoLoaderGuard";
import { fetchConsoleStat, fetchConsoleStatOrMissing } from "./consoleFiles";
import { readWithRetries } from "../lib/pollRead";
import { withActivation } from "../screens/Accounts/userSlots";
import { ENGINE_LONG_TIMEOUT_MS, ENGINE_TIMEOUT_MS, engineFetch, engineLongPost } from "../lib/engineFetch";
import { WORDED_ERROR_CODES } from "../lib/payloadErrors";
import { errorWithApiCode } from "../lib/apiError";
import { updateSource } from "../lib/updateSource";
// Logging wrapper: every command leaves a trace breadcrumb + logs failures at
// warn. See lib/invokeLogged.ts. (Channel still comes straight from core.)
import { isTauriEnv } from "../lib/tauriEnv";
import { toExtractResult, toFreePlan, type ExtractResult, type FreePlan } from "../lib/archiveName";
import { invoke } from "../lib/invokeLogged";
import { randomHexId } from "../lib/randomId";
import { APPINFO_VERSION_KEYS, installedAppVersion } from "../lib/versionNumbers";
import { noteJobWatched } from "../lib/watchedJobIds";
import { getCachedIcon, setCachedIcon } from "../lib/iconMemoryCache";
import {
  appendManualListLine,
  SMP_MANUAL_LIST_PATH,
} from "../lib/smpManualList";
import {
  ConsoleInstallRefusal,
  findConsoleInstall,
  titleIdFromParamJson,
  type ConsoleInstall,
} from "../lib/consoleInstall";

export interface FolderInspectResult {
  path: string;
  title: string | null;
  title_id: string | null;
  content_id: string | null;
  content_version: string | null;
  application_category_type: number | null;
  icon0_path: string | null;
  total_size: number;
  file_count: number;
  skipped_paths: string[];
  meta_source: "param.json" | "param.sfo" | "none";
}

/** Returned alongside a root inspect when the root is not a game but a
 *  single child subdir is — the Upload screen surfaces a "did you mean
 *  `<child>`?" chip using this. See `folder_inspect.rs::wrapped_game_hint`. */
export interface WrappedGameHint {
  path: string;
  title: string | null;
  title_id: string | null;
}

export interface FolderInspection {
  result: FolderInspectResult;
  wrapped_hint: WrappedGameHint | null;
}

type InspectFolderResponse =
  | {
      ok: true;
      result: FolderInspectResult;
      wrapped_hint: WrappedGameHint | null;
    }
  | { ok: false; error: string };

/**
 * Walk a local folder and extract a preview card for the Upload screen:
 * title, title_id, content_id, disk size, file count, icon0 path.
 *
 * Wraps `ps5upload_core::game_meta::inspect_folder`. Runs on a blocking
 * tokio thread so the renderer stays responsive during deep walks.
 */
/** "file" | "folder" | "other" | "missing". Used by the Upload screen's
 *  drag-drop handler to route the dropped path into the right picker. */
export async function pathKind(
  path: string,
): Promise<"file" | "folder" | "other" | "missing"> {
  const res = await invoke<{ kind: string }>("path_kind", { path });
  const k = res.kind;
  if (k === "file" || k === "folder" || k === "other" || k === "missing")
    return k;
  return "missing";
}

export async function inspectFolder(path: string): Promise<FolderInspection> {
  const res = await invoke<InspectFolderResponse>("inspect_folder", { path });
  if (!res.ok) throw new Error(res.error);
  return { result: res.result, wrapped_hint: res.wrapped_hint };
}

/** Central-directory preview of a `.zip` game dump. `total_uncompressed` is
 *  what lands on the PS5; `compressed_size` is what the user stores. Game
 *  fields are populated when the archive carries `sce_sys/param.json`. */
export interface ZipInspect {
  file_count: number;
  total_uncompressed: number;
  compressed_size: number;
  title: string | null;
  title_id: string | null;
  content_id: string | null;
  application_category_type: number | null;
  /** Path inside the zip that holds `sce_sys/` (the game root), or null. */
  game_root: string | null;
  /** The archive's file paths, at most 5000 (#645). Absent from an older engine. */
  entry_names?: string[] | null;
  /** True when `entry_names` is the whole archive. */
  entry_names_complete?: boolean;
}

/** A single progress tick from `zipInspectStream`. `entriesSeen` is the
 *  running CDFH-record count while the central directory is parsed —
 *  not the final `file_count` (which excludes directories and sanitized
 *  rejects) but a fine-grained "still moving" signal for the UI. */
export interface ZipInspectProgress {
  entries_seen: number;
}

/** Inspect a `.zip` without extracting it. Reads only the central directory
 *  (plus, at most, one small embedded param.json), so it's fast even for a
 *  100 GB archive. Throws if the file isn't a readable zip. The engine
 *  returns SSE — we forward
 *  every `progress` event through `onProgress` so the UI can show a live
 *  entry-count while the central directory is walked, then resolve to the
 *  final `ZipInspect` once the engine emits `event: done`.
 *
 *  This call has no short deadline: the Tauri client
 *  uses a **dead-man-switch watchdog** (no SSE chunk for 30 s → fail). On
 *  a healthy engine the keep-alive sends `: heartbeat` every 1 s, so the
 *  watchdog only fires for a genuinely wedged sidecar. This is what lets
 *  the call survive slow cold-cache reads on user-supplied storage
 *  (network mounts, spun-down USB HDDs, 100k+-entry dumps) without
 *  reintroducing the "engine request failed: error sending request"
 *  symptom that the 60 s `http_client()` timeout used to cause.
 *
 *  `onProgress` is fire-and-forget — if the callback throws, subsequent
 *  events still arrive; if it dies silently (e.g. component unmounted),
 *  the final ZipInspect still resolves. */
export async function zipInspectStream(
  zipPath: string,
  onProgress: (p: ZipInspectProgress) => void,
): Promise<ZipInspect> {
  const channel = new Channel<ZipInspectProgress>();
  channel.onmessage = onProgress;
  return invoke<ZipInspect>("zip_inspect_stream", {
    req: { zip_path: zipPath },
    onProgress: channel,
  });
}

// ── .7z (mirror the zip helpers) ──────────────────────────────────────────
// 7z support reuses the ZipInspect / ZipInspectProgress shapes — the engine
// returns the same fields. The host decompresses the archive's single LZMA2
// stream (commonly one .exfat image) forward-only and streams the files into
// the same AVA1 upload pipeline, so they land already-extracted on the PS5.
// Game metadata (title) is not surfaced for 7z: a 7z-of-.exfat has no
// host-visible param.json, so `title` etc. stay null.

/** Inspect a `.7z` without extracting it (file count + sizes). Fast even for a
 *  124 GB archive — only the small header is read. Throws if unreadable. Same
 *  dead-man-switch watchdog + progress channel as `zipInspectStream`. */
export async function sevenzInspectStream(
  archivePath: string,
  onProgress: (p: ZipInspectProgress) => void,
): Promise<ZipInspect> {
  const channel = new Channel<ZipInspectProgress>();
  channel.onmessage = onProgress;
  return invoke<ZipInspect>("sevenz_inspect_stream", {
    req: { archive_path: archivePath },
    onProgress: channel,
  });
}

// ── tar / .zst (mirror the 7z helpers) ────────────────────────────────────
// `.tar`, `.tar.zst`/`.tzst`, `.tar.gz`/`.tgz`, `.tar.xz`/`.txz`, `.tar.bz2`/`.tbz2`/`.tbz`, and a
// lone `.zst` (one file, named without `.zst`). A tar has no index: a compressed one is decoded
// once to list it, so this inspect takes as long as reading the archive (progress ticks count
// the files listed; the heartbeat keeps the watchdog quiet). The engine keeps the listing, so
// the upload that follows starts at once.
export async function tarInspectStream(
  archivePath: string,
  onProgress: (p: ZipInspectProgress) => void,
): Promise<ZipInspect> {
  const channel = new Channel<ZipInspectProgress>();
  channel.onmessage = onProgress;
  return invoke<ZipInspect>("tar_inspect_stream", {
    req: { archive_path: archivePath },
    onProgress: channel,
  });
}

// ─── Profile (avatar + offline-account username) ──────────────────────────

/** One offline-account name slot. */
export interface ProfileSlot {
  slot: number;
  name: string;
  type: string;
  flags: number;
  /** 0x-prefixed 64-bit hex. A STRING because the value exceeds 2^53. */
  id: string;
  activated: boolean;
  /** Activated by our offline flow (flags 0x1002) rather than a real PSN
   *  link. `activated` says it works; this says how it got there. */
  offline_activated: boolean;
}

/** A local console user (from /user/home enumeration). */
export interface ProfileUser {
  uid: number;
  uid_hex: string;
  username: string;
  /** Whether the user's account is activated (has an account ID). Missing: not known. */
  activated?: boolean;
}

/** Foreground user + local users + account-name slots. */
export interface ProfileInfo {
  ok: boolean;
  uid: number;
  uid_hex: string;
  username: string;
  users: ProfileUser[];
  slots: ProfileSlot[];
}

export type SquareMode = "crop" | "fit";

/** Read the foreground user, the console's local users, and the
 *  offline-account name slots. */
export async function profileInfo(addr?: string): Promise<ProfileInfo> {
  return withActivation(await invoke<ProfileInfo>("profile_info", { req: { addr: addr ?? null } }));
}

/** Rename an offline-account name slot (1-based). */
export async function profileSetUsername(
  slot: number,
  name: string,
  addr?: string,
): Promise<void> {
  await invoke("profile_set_username", {
    req: { addr: addr ?? null, slot, name },
  });
}

/** Rename a local console user (the active profile's display name). */
export async function profileRenameUser(
  uid: number,
  name: string,
  addr?: string,
): Promise<void> {
  await invoke("profile_rename_user", {
    req: { addr: addr ?? null, uid, name },
  });
}

/** Activate an offline-account slot (id derived from the name if omitted).
 *
 *  `id` is a STRING ("0x…" or decimal), never a number: an account id is
 *  64-bit and JavaScript cannot represent anything above 2^53 exactly, so
 *  sending it as a JSON number would round it and activate a different id
 *  than the caller asked for. The engine accepts either form. */
export async function profileActivate(
  slot: number,
  id?: string | null,
  addr?: string,
  uid?: number | null,
): Promise<ProfileActivated> {
  const resp = await invoke<ProfileActivated & { error?: string | null }>("profile_activate", {
    req: { addr: addr ?? null, slot, id: id ?? null, uid: uid ?? null },
  });
  return assertOk(resp, "Activate profile");
}

/** What an activation did to the user's trophy files (#853), when a user goes with the slot and
 *  its account id changed: `null` when nothing was asked of them. */
export interface ActivationTrophies {
  changed?: number;
  failed?: number;
  left?: number;
  backup?: string;
  /** "game_running": a game was open, so the files were not touched. */
  skipped?: string;
  title_id?: string;
  error?: string;
}

export interface ProfileActivated {
  ok: boolean;
  id: string;
  old_id?: string | null;
  trophies?: ActivationTrophies | null;
}

/** One trophy file the fix looked at. */
export interface TrophyFile {
  path: string;
  /** would_change, changed, already, other_id, other_user, bad_hash, unknown_format,
   *  changed_meanwhile, backup_failed, write_failed */
  state: string;
  from: string;
  anchor: boolean;
  extra: number;
}

export interface TrophyFixResult {
  ok: boolean;
  uid: number;
  dry_run: boolean;
  old: string | null;
  new: string;
  files: TrophyFile[];
  more: boolean;
  backup: string;
  scanned: number;
  changed: number;
  already: number;
  left: number;
  failed: number;
}

/** Puts the account id of `slot` into user `uid`'s trophy files that name another one (#853).
 *  `dryRun` (the default) changes nothing and says what would change. */
export async function profileTrophiesFix(
  uid: number,
  slot: number,
  dryRun: boolean,
  addr: string,
): Promise<TrophyFixResult> {
  const resp = await invoke<TrophyFixResult & { error?: string | null }>("profile_trophies_fix", {
    req: { addr, uid, slot, dry_run: dryRun },
  });
  return assertOk(resp, dryRun ? "Check trophy files" : "Repair trophy files");
}

/** Puts a trophy backup the fix kept on the console back. */
export async function profileTrophiesRestore(
  uid: number,
  backup: string,
  addr: string,
): Promise<{ ok: boolean; restored: number; failed: number }> {
  const resp = await invoke<{
    ok: boolean;
    restored: number;
    failed: number;
    error?: string | null;
  }>("profile_trophies_restore", { req: { addr, uid, backup } });
  return assertOk(resp, "Undo the trophy repair");
}

/** What the console says about a user's PlayStation Network sign-in (np-fake-signin): whether
 *  a backup from before the first sign-in is kept on it, and the values that decide how the
 *  console treats the account. `null` where the registry could not be read. */
export interface NpState {
  ok: boolean;
  slot: number;
  uid: number;
  backup: boolean;
  backup_slot: number;
  online_id: string;
  /** NP_date_of_birth; np-fake-signin's template sets 1983-04-12. */
  dob: string;
  auth_dat: boolean;
  config_dat: boolean;
  sub_account: number | null;
  offline_adult: number | null;
  age: number | null;
  login_flag: number | null;
}

/** The sign-in state of `uid` (0 = the foreground user) for account slot `slot`. */
export async function profileNpState(slot: number, uid: number, addr: string): Promise<NpState> {
  const resp = await invoke<NpState & { error?: string | null }>("profile_np_state", {
    req: { addr, slot, uid },
  });
  return assertOk(resp, "Read the sign-in state");
}

/** Keep, on the console, everything np-fake-signin is about to overwrite. A backup already
 *  there is kept (it is the state from before the first sign-in); `created` says whether a new
 *  one was written. */
export async function profileNpBackup(
  slot: number,
  uid: number,
  addr: string,
): Promise<{ ok: boolean; created: boolean }> {
  const resp = await invoke<{ ok: boolean; created: boolean; error?: string | null }>(
    "profile_np_backup",
    { req: { addr, slot, uid } },
  );
  return assertOk(resp, "Back up the sign-in state");
}

/** Put the kept sign-in state back: undoes np-fake-signin once the PS5 restarts. */
export async function profileNpRestore(
  uid: number,
  addr: string,
): Promise<{ ok: boolean; written: number }> {
  const resp = await invoke<{ ok: boolean; written: number; error?: string | null }>(
    "profile_np_restore",
    { req: { addr, slot: 0, uid } },
  );
  return assertOk(resp, "Undo the sign-in");
}

/** Delete a local user account. */
export async function userDelete(
  uid: number,
  wipeSaves: boolean,
  addr?: string,
): Promise<{ ok: boolean; uid: number }> {
  const resp = await invoke<{
    ok: boolean;
    uid: number;
    error?: string | null;
  }>("user_delete", {
    req: { addr: addr ?? null, uid, wipe_saves: wipeSaves },
  });
  return assertOk(resp, "Delete user");
}

// ─── Backup & restore ───────────────────────────────────────────────────

export interface BackupEntry {
  tag: string;
  timestamp: number;
  files: number;
  bytes: number;
  /** Some of what it was made from could not be copied. */
  partial?: boolean;
}

export interface BackupList {
  snapshots: BackupEntry[];
}

export interface BackupSnapshotResult {
  ok: boolean;
  tag: string;
  timestamp: number;
  files: number;
  bytes: number;
}

export interface BackupRestoreResult {
  ok: boolean;
  tag: string;
  restored: number;
  /** Entries not used (outside the allowed folders, damaged); absent from an older engine. */
  skipped?: number;
  /** Files that could not be written back. */
  failed?: number;
  /** Some files came back and some did not. */
  partial?: boolean;
}

/** Snapshot a file or directory tree under a backup tag. */
export async function backupSnapshot(
  tag: string,
  path: string,
  addr?: string,
): Promise<BackupSnapshotResult> {
  const resp = await invoke<BackupSnapshotResult>("backup_snapshot", {
    req: { addr: addr ?? null, tag, path },
  });
  return assertOk(resp, "Create backup snapshot");
}

/** List snapshots, optionally filtered by tag. */
export async function backupList(
  addr?: string,
  tag?: string,
): Promise<BackupList> {
  return invoke("backup_list", {
    req: { addr: addr ?? null, tag: tag ?? null },
  });
}

/** Restore a snapshot by tag + timestamp. */
export async function backupRestore(
  tag: string,
  timestamp: number,
  addr?: string,
): Promise<BackupRestoreResult> {
  const resp = await invoke<BackupRestoreResult>("backup_restore", {
    req: { addr: addr ?? null, tag, timestamp },
  });
  return assertOk(resp, "Restore backup");
}

/** Delete a snapshot by tag + timestamp. */
export async function backupDelete(
  tag: string,
  timestamp: number,
  addr?: string,
): Promise<{ ok: boolean; tag: string; timestamp: number }> {
  const resp = await invoke<{
    ok: boolean;
    tag: string;
    timestamp: number;
    error?: string | null;
  }>("backup_delete", {
    req: { addr: addr ?? null, tag, timestamp },
  });
  return assertOk(resp, "Delete backup");
}

/** Render a 440² crop/fit preview of `imagePath`. Returns a PNG data URL. */
export async function profileAvatarPreview(
  imagePath: string,
  mode: SquareMode,
  crop?: { x: number; y: number },
): Promise<string> {
  const res = await invoke<{ data_url: string }>("profile_avatar_preview", {
    req: { image_path: imagePath, mode, crop },
  });
  return res.data_url;
}

/** Read a user's CURRENT avatar from the PS5 (the squared PNG in Sony's
 *  profile cache), so the picture box can show it by default before a change.
 *  Returns a PNG data URL, or null when the user has no readable custom avatar
 *  (e.g. a stock PSN avatar) — the caller then shows its placeholder. */
export async function profileAvatarCurrent(
  uid: number,
  addr?: string,
): Promise<string | null> {
  const res = await invoke<{ data_url: string | null }>(
    "profile_avatar_current",
    { req: { addr: addr ?? null, uid } },
  );
  return res.data_url;
}

/** Result of an avatar apply: which user it landed on + how many files. */
export interface AvatarApplied {
  uid: number;
  username: string;
  files_copied: number;
}

/** Build + stage + apply a profile avatar from a host image file. Targets
 *  `uid` (0 → resolve the foreground user host-side). */
export async function profileApplyAvatar(
  imagePath: string,
  mode: SquareMode,
  uid?: number | null,
  username?: string | null,
  addr?: string,
  crop?: { x: number; y: number },
): Promise<AvatarApplied> {
  return invoke<AvatarApplied>("profile_apply_avatar", {
    req: {
      addr: addr ?? null,
      image_path: imagePath,
      mode,
      crop,
      uid: uid ?? null,
      username: username ?? null,
    },
  });
}

/**
 * Send the payload ELF to the PS5's ELF loader.
 *
 * `port` defaults to 9021 — the shared elfldr convention every
 * mainstream PS5 loader binds. Pass an override only if you're
 * targeting a custom loader that listens on a different port. Wraps
 * `commands::payload_send` in Rust.
 */
/**
 * Reject when the payload refused an action.
 *
 * The payload answers a refused command with `ok:false` inside an
 * otherwise successful response, so `await` alone reports success and the
 * screen shows nothing. That is how "Start FTP Server" could fail with
 * `bind_failed` and look like a dead button.
 *
 * Use this for *actions* only. Status queries also return `ok:false`, but
 * there it means "this console doesn't expose the feature" — screens
 * render that as an empty state, and throwing would turn a graceful
 * degradation into an error banner.
 */
function assertOk<T extends { ok?: boolean; error?: string | null }>(
  resp: T,
  what: string,
  detail?: (r: T) => string | undefined,
): T {
  if (resp && resp.ok === false) {
    const extra = detail?.(resp);
    const reason = resp.error ?? undefined;
    const parts = [reason, extra].filter(Boolean).join(" ");
    throw new Error(parts ? `${what}: ${parts}` : `${what} failed`);
  }
  return resp;
}

/*
 * A wrapper with no caller in this app is not automatically dead.
 *
 * The engine is a documented, scriptable HTTP API — the README points
 * CLI and CI users straight at /api/* — and several wrappers here are the
 * typed client for routes that exist for that audience rather than for a
 * screen. As of 2026-08, seventeen are UI-unreferenced, and most back a
 * live engine route with browserInvoke plumbing behind them
 * (profile/activate, users/list, volumes, zip/inspect, …).
 *
 * Before deleting one, check for an engine route and a browserInvoke
 * case. If both exist, it is API surface, not debris.
 */

/** How a helper send is asked for (the engine's helper gate, engine helper_send.rs). Every field
 *  is optional; an older engine ignores them. */
export interface HelperSendOptions {
  /** `auto`: nobody asked (the reconnect loop, a queue's recovery, the automatic update), with
   *  the stricter rules. `explicit` (the default): a person asked. */
  mode?: "auto" | "explicit";
  /** The person confirmed "Send anyway". */
  force?: boolean;
  /** Unattended only: the caller means to replace a helper that answers (an older one). */
  replace?: boolean;
  /** This app's version, which an unattended send's helper must match. */
  appVersion?: string;
}

export async function sendPayload(
  ip: string,
  elfPath: string,
  port?: number,
  opts: HelperSendOptions = {},
): Promise<{ viaPayloadManager: boolean; unstamped: boolean }> {
  const resp = await invoke<{
    ok?: boolean;
    status?: string;
    error?: string;
    refused?: string;
    forceable?: boolean;
    retry_after_ms?: number | null;
    via_payload_manager?: boolean;
    unstamped?: boolean;
  }>("payload_send", {
    ip,
    path: elfPath,
    port: port ?? null,
    mode: opts.mode ?? null,
    force: opts.force ?? null,
    replace: opts.replace ?? null,
    appVersion: opts.appVersion ?? null,
  });
  if (resp && resp.ok === false) {
    if (resp.refused) {
      throw new PayloadSendRefused(resp.refused, {
        message: resp.status,
        forceable: resp.forceable === true,
        retryAfterMs: typeof resp.retry_after_ms === "number" ? resp.retry_after_ms : null,
      });
    }
    const why = resp.error ?? resp.status ?? "payload_send failed";
    // The address takes a connection on every port (a VPN's own server): nothing was sent.
    if (/\bnot_a_console\b/.test(why)) {
      throw new Error(
        trStatic(
          "connection_not_a_ps5",
          "{host} answers on every port, so it isn't your PS5. It is probably a VPN. Enter your PS5's own IP address: on the PS5, open Settings › Network › View Connection Status.",
          { host: hostOf(ip) },
        ),
      );
    }
    throw new Error(why);
  }
  return {
    viaPayloadManager: resp?.via_payload_manager === true || sentViaPayloadManager(resp?.status),
    unstamped: resp?.unstamped === true,
  };
}

/** A send that should not go now, by the engine's reason (`pkg_install_busy`, `helper_busy`,
 *  `loader_busy`, and for helper sends `recent_send`, `console_busy`, `send_budget_spent`...):
 *  `payloadSendRefusalText` says it. `forceable`: a person may send anyway (`force`). */
export class PayloadSendRefused extends Error {
  readonly forceable: boolean;
  readonly retryAfterMs: number | null;
  /** The engine's own sentence, when it gave one. */
  readonly detail: string | null;
  constructor(
    readonly code: string,
    info: { message?: string | null; forceable?: boolean; retryAfterMs?: number | null } = {},
  ) {
    super(code);
    this.name = "PayloadSendRefused";
    this.forceable = info.forceable === true;
    this.retryAfterMs = info.retryAfterMs ?? null;
    this.detail = info.message && info.message !== code ? info.message : null;
  }
}

/** The version of the helper this app sends (its version marker), or null when it does not say
 *  (a build from before 12.6.15, a stand-in, or an engine too old to tell). Desktop: the bundled
 *  ELF; browser: the engine's own helper. */
export async function bundledHelperVersion(): Promise<string | null> {
  const resp = await invoke<{ version?: string | null }>(
    isTauriEnv() ? "payload_bundled_path" : "payload_bundled_info",
  );
  return typeof resp?.version === "string" && resp.version ? resp.version : null;
}

/** `sendPayload` for a send the user started (Send, a catalogue card, a playlist step): asks the
 *  engine first, so it does not land in an install or an elfldr swap, or stop the helper under a
 *  running job. The app's own helper recovery uses `sendPayload` as it is. */
export async function sendPayloadChecked(
  ip: string,
  elfPath: string,
  port?: number,
  /** An unattended playlist's step: never through Payload Manager (#903). */
  unattended = false,
): Promise<{ viaPayloadManager: boolean }> {
  // An FTP server takes the connection and drops what it is sent: all the app could say was
  // "Broken pipe" (someone had typed 2121 as the loader's port).
  if (port === 21 || port === 2121) throw new PayloadSendRefused("ftp_port");
  // The web UI's send is made by the engine, which does this check itself. The question below
  // only exists in the desktop app: asked from a browser it failed every catalogue send with
  // "needs the desktop app".
  if (isTauriEnv()) {
    const check = await invoke<{ ok?: boolean; status?: string }>("payload_send_check", {
      ip,
      path: elfPath,
      port: port ?? null,
    });
    if (check?.ok === false) throw new PayloadSendRefused(check.status ?? "loader_busy");
  }
  const sent = await sendPayload(ip, elfPath, port, unattended ? { mode: "auto" } : {});
  // A kernel patcher (kstuff) sent by hand counts too: the auto-run playlist does not send it
  // again in this console boot (lib/autoLoaderGuard).
  const patcher = kernelPatcherOf({ path: elfPath });
  if (patcher) rememberKernelSend(hostOf(ip), patcher, Date.now());
  return sent;
}

/**
 * Send a payload that is already on the console (`path`, a .elf/.bin) to its
 * loader on :9021: the engine reads it back through the helper and sends it
 * under the same loader lock an install uses. Refused while an install runs on
 * that console (`pkg_install_busy`), for a non-ELF (`payload_not_elf`) and for a
 * ps5upload helper image (`payload_is_helper`).
 */
export async function loadConsolePayload(host: string, path: string): Promise<{ bytes: number }> {
  const sent = await invoke<{ bytes: number }>("ps5_payload_load_console", { host, path });
  // A kernel patcher (kstuff) loaded from Files counts too, as in sendPayloadChecked: the
  // auto-run playlist does not send it again in this console boot (lib/autoLoaderGuard).
  const patcher = kernelPatcherOf({ path });
  if (patcher) rememberKernelSend(hostOf(host), patcher, Date.now());
  return sent;
}

/**
 * A playlist step's payload stored on the console (#900): the engine reads `path` back through
 * the helper and sends it to the loader the way it sends a file on this computer (the same
 * refusals, loader lock, ELF check and size cap; `POST /api/payload/send {console_path}`). Only
 * an engine whose `/api/version` caps say `payload_console_path` takes it.
 */
export async function sendConsolePayload(
  host: string,
  path: string,
  port?: number,
  unattended = false,
): Promise<{ viaPayloadManager: boolean }> {
  const res = await engineFetch(`${getEngineUrl()}/api/payload/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ host, port: port ?? null, console_path: path, ...(unattended ? { mode: "auto" } : {}) }),
    timeoutMs: 120_000,
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
    status?: string;
    via_payload_manager?: boolean;
  };
  if (res.status === 409 && body.error) {
    throw new PayloadSendRefused(body.error, { message: body.message ?? null });
  }
  if (!res.ok) throw new Error(body.error ?? body.status ?? `HTTP ${res.status}`);
  return {
    viaPayloadManager: body.via_payload_manager === true || sentViaPayloadManager(body.status),
  };
}

/** Whether payload_send's status says the loader port was dead and the file
 *  was launched through Payload Manager instead (core payload_lifecycle.rs). */
export function sentViaPayloadManager(status: string | undefined): boolean {
  return /through Payload Manager/i.test(status ?? "");
}

// ─── Transfer jobs ────────────────────────────────────────────────────────

/** Start a single-file upload. Returns the job id; poll `jobStatus(id)`
 *  until terminal. `txId` is optional — pass a stable hex string when you
 *  want the engine to reuse an earlier tx (for resume); omit it to let
 *  the engine mint a fresh one. */
export async function startTransferFile(
  src: string,
  dest: string,
  addr: string,
  txId?: string | null,
  bandwidthCapMbps?: number,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_file", {
    req: {
      src,
      dest,
      addr,
      tx_id: txId ?? null,
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
    },
  });
  return res.job_id;
}

/** Start a recursive directory upload. `destRoot` is the final remote
 *  directory whose contents should mirror `srcDir`'s contents. Callers
 *  that want `/data/homebrew/MyGame` must pass that full path, not the
 *  parent `/data/homebrew`. Overwrites whatever is already there — use
 *  `startTransferDirReconcile` for resume. */
export async function startTransferDir(
  srcDir: string,
  destRoot: string,
  addr: string,
  txId?: string | null,
  excludes?: string[],
  bandwidthCapMbps?: number,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_dir", {
    req: {
      src_dir: srcDir,
      dest_root: destRoot,
      addr,
      tx_id: txId ?? null,
      excludes: excludes ?? [],
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
    },
  });
  return res.job_id;
}

/** Start ONE upload job for a set of files (POST /api/transfer/file-list): each `src` lands
 *  at its `dest` (absolute, below `destRoot`). One AVA1 job instead of one per file, so a pick
 *  of thousands of small files goes at the console's small-file speed rather than paying a
 *  job's setup for each. `txId` (32 hex): the same list under the same id resumes, the
 *  console's journal skipping the files it already has. The engine stats every source before
 *  it answers with the job id, hence the long request (a slow disk, tens of thousands of
 *  files). */
export async function startTransferFileList(
  destRoot: string,
  files: { src: string; dest: string }[],
  addr: string,
  txId?: string | null,
  bandwidthCapMbps?: number,
): Promise<{ jobId: string; unreadable: string[] }> {
  const res = await invoke<{
    job_id: string;
    skipped_unreadable?: { path: string; error: string }[];
  }>("transfer_file_list", {
    req: {
      dest_root: destRoot,
      files,
      addr,
      tx_id: txId ?? null,
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
    },
  });
  return {
    jobId: res.job_id,
    unreadable: (res.skipped_unreadable ?? []).map((s) => s.path),
  };
}

/** Start a zip-archive upload. The engine decompresses on the host so files
 *  land already extracted under `destRoot` — no temp copy of the whole game,
 *  no payload changes. Same `destRoot` contract as `startTransferDir`: pass
 *  the full final directory (e.g. `/data/homebrew/MyGame`). */
export async function startTransferZip(
  zipPath: string,
  destRoot: string,
  addr: string,
  txId?: string | null,
  excludes?: string[],
  bandwidthCapMbps?: number,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_zip", {
    req: {
      zip_path: zipPath,
      dest_root: destRoot,
      addr,
      tx_id: txId ?? null,
      excludes: excludes ?? [],
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
    },
  });
  return res.job_id;
}

/** Start a `.7z`-archive upload. Same contract as `startTransferZip` — the
 *  engine decompresses host-side and the files land already-extracted under
 *  `destRoot`. The common case is a single `.exfat` image. Resume after a
 *  drop re-decompresses from the start (LZMA2 can't seek) and re-sends only
 *  un-acked shards. */
export async function startTransfer7z(
  archivePath: string,
  destRoot: string,
  addr: string,
  txId?: string | null,
  excludes?: string[],
  bandwidthCapMbps?: number,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_7z", {
    req: {
      archive_path: archivePath,
      dest_root: destRoot,
      addr,
      tx_id: txId ?? null,
      excludes: excludes ?? [],
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
    },
  });
  return res.job_id;
}

/** Start a tar or `.zst` upload. Same contract as `startTransfer7z`. A compressed tar that was
 *  not inspected first is listed inside the job (its `phase` is "listing" until then). */
export async function startTransferTar(
  archivePath: string,
  destRoot: string,
  addr: string,
  txId?: string | null,
  excludes?: string[],
  bandwidthCapMbps?: number,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_tar", {
    req: {
      archive_path: archivePath,
      dest_root: destRoot,
      addr,
      tx_id: txId ?? null,
      excludes: excludes ?? [],
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
    },
  });
  return res.job_id;
}

/** Preview a `.rar` (file count + uncompressed size). `password` for encrypted
 *  archives. Throws an Error whose message contains `rar_password_required`
 *  (encrypted headers) or `rar_password_wrong` so the UI can prompt/re-prompt.
 *  Desktop only — see `engineCaps().rar`. */
export async function rarInspect(
  archivePath: string,
  password?: string | null,
): Promise<ZipInspect> {
  return invoke<ZipInspect>("rar_inspect", {
    req: { archive_path: archivePath, password: password ?? null },
  });
}

/** Upload a `.rar`'s contents (any volume set), host-extracted so files land
 *  already-extracted on the PS5. `password` for encrypted archives. Desktop
 *  only. */
export async function startTransferRar(
  archivePath: string,
  destRoot: string,
  addr: string,
  password?: string | null,
  txId?: string | null,
  excludes?: string[],
  bandwidthCapMbps?: number,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_rar", {
    req: {
      archive_path: archivePath,
      dest_root: destRoot,
      addr,
      tx_id: txId ?? null,
      excludes: excludes ?? [],
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
      password: password ?? null,
    },
  });
  return res.job_id;
}

export type ReconcileMode = "fast" | "safe";

/** Resume-friendly folder upload. The engine walks the PS5 destination,
 *  diffs by size (fast) or BLAKE3 hash (safe), then only sends the
 *  delta. Identical API to `startTransferDir` otherwise. Progress bar
 *  ends up tracking only what actually needs sending.
 *
 *  `txId` drives cross-session shard-level resume: pass the tx_id that
 *  was used on the interrupted attempt, and the engine will set
 *  `TX_FLAG_RESUME` on its retries so the payload can surface
 *  `last_acked_shard` from its journal. Without this, resume is
 *  limited to file-level reconcile (skip already-present files). */
export async function startTransferDirReconcile(
  srcDir: string,
  destRoot: string,
  addr: string,
  mode: ReconcileMode,
  txId?: string | null,
  excludes?: string[],
  bandwidthCapMbps?: number,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_dir_reconcile", {
    req: {
      src_dir: srcDir,
      dest_root: destRoot,
      addr,
      mode,
      tx_id: txId ?? null,
      excludes: excludes ?? [],
      bandwidth_cap_mbps:
        bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
    },
  });
  return res.job_id;
}

// ─── Cross-session resume tx_id persistence ─────────────────────────────
//
// The Tauri side keeps a JSON store of (host, src, dest) → tx_id_hex so
// the client can offer a real shard-level resume across app restarts,
// not just within-session retry. 24h TTL on each record; expired entries
// are pruned on lookup. See src-tauri/src/commands/persistence.rs for
// the schema.

/** Look up the tx_id we registered for this (host, src, dest) on a
 *  prior upload attempt. Returns null when no non-expired record exists;
 *  caller should generate a fresh tx_id in that case. */
export async function resumeTxidLookup(
  host: string,
  src: string,
  dest: string,
): Promise<string | null> {
  // The record lives in the desktop app; a browser has none and starts with a new id.
  if (!isTauriEnv()) return null;
  const res = await invoke<{ tx_id_hex: string | null }>("resume_txid_lookup", {
    req: { host, src, dest },
  });
  return res.tx_id_hex ?? null;
}

/** Register the tx_id the client is about to send to the engine. Called
 *  at upload start so a later Resume click can recover it. */
export async function resumeTxidRemember(
  host: string,
  src: string,
  dest: string,
  txIdHex: string,
  mode: "reconcile" | "dir" | "file",
): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke("resume_txid_remember", {
    req: { host, src, dest, tx_id_hex: txIdHex, mode },
  });
}

/** Drop the tx_id record for (host, src, dest). Called on successful
 *  Done (nothing to resume) and on explicit Override (user is starting
 *  over; keeping the stale tx_id would skip shards on the next Resume
 *  click that shouldn't be skipped). */
export async function resumeTxidForget(
  host: string,
  src: string,
  dest: string,
): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke("resume_txid_forget", {
    req: { host, src, dest },
  });
}

/** Generate a fresh 16-byte tx_id as a 32-char lowercase hex string.
 *  Matches the format the engine's `parse_or_random_tx_id` accepts.
 *  Uses Web Crypto's UUIDv4 generator for a CSPRNG source — collisions
 *  across the payload's tx table would corrupt other uploads, so "good
 *  random" actually matters here. */
/** Start a PS5 → host download job. `kind` is the caller's known
 *  classification — Library/FileSystem rows already know whether
 *  they're showing a file or a folder, so we trust the hint and
 *  skip a remote stat round-trip. Returns the engine job_id; poll
 *  via `jobStatus` to track progress + terminal state. */
export async function startTransferDownload(
  srcPath: string,
  destDir: string,
  transferAddr: string,
  kind: "file" | "folder",
  unsafeRead: boolean = false,
  /** A move to a saved server (`destDir` is `remote://…`): the engine deletes the source on the
   *  PS5 only once the copy is complete and checked there. */
  removeSource: boolean = false,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_download", {
    req: {
      src_path: srcPath,
      dest_dir: destDir,
      addr: transferAddr,
      kind,
      unsafe_read: unsafeRead,
      ...(removeSource ? { remove_source: true } : {}),
    },
  });
  return res.job_id;
}

/** Download a PS5 file/folder straight into a `.zip` at `destZip`, streamed
 *  through Deflate as it downloads (no scratch dir). Returns the job_id —
 *  poll job_status for progress, same as a plain download. The caller has its person's answer
 *  about a file already at `destZip` (the save dialog asks, and the phones pick a free name). */
export async function startTransferDownloadZip(
  srcPath: string,
  destZip: string,
  transferAddr: string,
  kind: "file" | "folder",
  unsafeRead: boolean = false,
): Promise<string> {
  const res = await invoke<{ job_id: string }>("transfer_download_zip", {
    req: {
      src_path: srcPath,
      dest_zip: destZip,
      addr: transferAddr,
      kind,
      unsafe_read: unsafeRead,
      existing: "replace",
    },
  });
  return res.job_id;
}

// ─── Folder diff (pre-upload preview) ─────────────────────────────────

export interface DirDiffPreview {
  to_send_count: number;
  to_send_bytes: number;
  already_present_count: number;
  already_present_bytes: number;
  /** First 32 relpaths that would be sent. Renderer can show these
   *  as a "preview list" without overwhelming the UI on large diffs. */
  sample_to_send: string[];
}

/** Pre-flight diff: shows what would change without doing the upload.
 *  Always uses Fast (size-only) reconcile mode. */
export async function dirDiffPreview(
  srcDir: string,
  destRoot: string,
  transferAddr: string,
  excludes: string[],
): Promise<DirDiffPreview> {
  return invoke<DirDiffPreview>("transfer_dir_diff_preview", {
    srcDir,
    destRoot,
    addr: transferAddr,
    excludes,
  });
}

/** Where the browser keeps the upload queue. The desktop app writes a
 *  real file via persistence.rs; a browser has no such thing, and the
 *  engine's copy would be shared by every browser pointed at it — so
 *  this is deliberately per-browser, like the rest of the web UI's
 *  settings. */
export const UPLOAD_QUEUE_KEY = "ps5upload.uploadQueue";

/** Whole-document load for the upload-queue store. The renderer owns
 *  the shape — see state/uploadQueue.ts. Returns `{}` for first-time
 *  use (Tauri returns the empty default from persistence.rs). */
export async function uploadQueueLoad<T = unknown>(): Promise<T> {
  if (!isTauriEnv()) {
    try {
      const raw = localStorage.getItem(UPLOAD_QUEUE_KEY);
      return (raw ? JSON.parse(raw) : {}) as T;
    } catch {
      // Private windows and blocked site-data both throw here. An
      // unreadable queue is an empty queue, not a broken app.
      return {} as T;
    }
  }
  return invoke<T>("upload_queue_load");
}

/** Whole-document save for the upload-queue store. Caller is
 *  responsible for serializing concurrent saves; the Tauri side has a
 *  per-store mutex so worst case is ordering, not corruption.
 *
 *  In the browser this used to throw BrowserUnsupportedError on every
 *  queue mutation, which the Upload screen surfaced as a red "Save
 *  failed — free disk space or fix permissions" banner on an install
 *  that had in fact succeeded (#300). */
export async function uploadQueueSave(doc: unknown): Promise<void> {
  if (!isTauriEnv()) {
    try {
      localStorage.setItem(UPLOAD_QUEUE_KEY, JSON.stringify(doc));
    } catch (e) {
      // Quota exhaustion is the one case worth reporting: it means the
      // queue silently stopped persisting. Everything else (private
      // window, blocked storage) is a no-op by design.
      const wrapped = new Error(
        `couldn't save the upload queue in this browser: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      // Keep the original around for the log bundle (eslint's
      // preserve-caught-error rule enforces this); the target is ES2020,
      // so `cause` is assigned rather than passed to the constructor.
      (wrapped as Error & { cause?: unknown }).cause = e;
      throw wrapped;
    }
    return;
  }
  await invoke("upload_queue_save", { doc });
}

/** Whole-document load for the payload-playlist store. */
export async function payloadPlaylistsLoad<T = unknown>(): Promise<T> {
  return invoke<T>("payload_playlists_load");
}

/** Whole-document save for the payload-playlist store. */
export async function payloadPlaylistsSave(doc: unknown): Promise<void> {
  await invoke("payload_playlists_save", { doc });
}

export function generateTxIdHex(): string {
  // Do not call crypto.randomUUID() directly here. It is absent when the
  // Docker/self-hosted UI is opened through a plain-HTTP LAN address, which
  // used to strand folder uploads forever at "Starting…" before the engine
  // received POST /api/transfer/dir (#290).
  return randomHexId();
}

export interface DestinationProbe {
  exists: boolean;
  entryCount: number;
  totalBytes: number;
  /** The folder holds more than `entryCount`: only one page was counted. */
  more?: boolean;
}

export interface Volume {
  path: string;
  mount_from?: string;
  fs_type: string;
  total_bytes: number;
  free_bytes: number;
  /** A small working margin left out of what an upload may take (room for metadata and for
   * other activity on the drive; at most 1 GiB). It is not what the PS5 holds back on internal
   * storage: that is already out of `free_bytes`, and its growth is in `likely_fits_bytes`. */
  safety_reserve_bytes?: number;
  /** Bytes a new upload may safely allocate after the reserve above. */
  allocatable_bytes?: number;
  /** How much new data is likely to fit. Less than `allocatable_bytes` on internal storage,
   *  where the PS5 holds back about a fifth more as data is written (measured); equal to it
   *  elsewhere. Absent from an older engine. For telling the user, never for refusing. */
  likely_fits_bytes?: number;
  writable: boolean;
  is_placeholder?: boolean;
  /** For `/mnt/ps5upload/*` mounts, the backing image file. Empty
   *  string on storage drives or on mounts predating the tracker. */
  source_image?: string;
  /** The drive's own id (its disk serial, else its file system's serial with its size, else
   *  the marker file naming writes): the same drive keeps it wherever it is mounted (#1161).
   *  Absent when the drive can't be told apart, and from older helpers. */
  drive_id?: string;
  /** For a USB / M.2 drive, what each step of the helper's id lookup gave (diagnostics). Its
   *  presence also says the helper reads the marker file, so a drive without an id can be named. */
  drive_id_why?: string;
  /** The name the user gave this drive (see `lib/driveNames.ts`). */
  drive_name?: string;
}

/** Capacity suitable for a new allocation. Older payloads do not publish the
 * reserve-aware field, so retain their raw-free behavior as a compatibility
 * fallback; the engine still applies its own conservative preflight. */
export function volumeAllocatableBytes(volume: Volume): number {
  return Math.max(0, volume.allocatable_bytes ?? volume.free_bytes);
}

/** How much new data is likely to fit on a volume (see `Volume.likely_fits_bytes`). */
export function volumeLikelyFitsBytes(volume: Volume): number {
  const room = volumeAllocatableBytes(volume);
  return Math.max(0, Math.min(room, volume.likely_fits_bytes ?? room));
}

/** Enumerate the PS5's mounted storage volumes (internal + extended), with
 *  total/free bytes. Thin wrapper over the `ps5_volumes` command. */
export async function listVolumes(transferAddr: string): Promise<Volume[]> {
  const addr = toMgmtAddr(transferAddr);
  const res = await invoke<{ volumes?: Volume[] }>("ps5_volumes", { addr });
  return res?.volumes ?? [];
}

/** Bytes free on the roomiest drive a game install can land on: the internal storage or an
 *  extended-storage `/mnt/ext*` mount. A package lands on one drive, so the sum across drives
 *  would over-promise. Best-effort: returns null if volumes can't be read (so a check that can't
 *  run never blocks the install).
 *
 *  Internal is reported as `/user` on some consoles and `/data` on others (both
 *  are the one main data partition where `/user/app` lives) — we pick ONE of
 *  them (prefer `/user`). */
export async function installFreeBytes(
  transferAddr: string,
): Promise<number | null> {
  try {
    const vols = await listVolumes(transferAddr);
    if (vols.length === 0) return null;
    const real = vols.filter((v) => !v.is_placeholder);
    const internal =
      real.find((v) => v.path === "/user") ??
      real.find((v) => v.path === "/data");
    const drives = [
      ...(internal ? [internal] : []),
      ...real.filter((v) => v.path.startsWith("/mnt/ext")),
    ];
    return drives.length > 0 ? Math.max(...drives.map(volumeAllocatableBytes)) : null;
  } catch {
    return null;
  }
}

export interface SearchHit {
  path: string;
  name: string;
  size: number;
  kind: string;
}

/** Client-side recursive search. Walks writable volumes via FS_LIST_DIR,
 *  filters entries whose names match the glob (wildcards `*` and `?`).
 *  Slow for huge trees (every dir = one FS_LIST_DIR round-trip), but
 *  zero payload-side infrastructure required. `minSize` filters out
 *  entries smaller than the threshold (bytes); 0 = no filter.
 *
 *  Safety: caps total entries scanned + max depth so a pathological
 *  input can't peg the app. Returns partial results with a `truncated`
 *  flag when the budget is exhausted. */
export interface SearchProgress {
  scanned: number;
  hits: number;
  currentPath: string;
}

/** Additional result field: `cancelled` is true when the caller aborted
 *  mid-scan via the AbortSignal. Distinct from `truncated` (caller-level
 *  limit hit): callers want to know why they got partial results. */
export async function searchPS5(
  transferAddr: string,
  pattern: string,
  minSize: number,
  onProgress?: (p: SearchProgress) => void,
  roots?: string[],
  signal?: AbortSignal,
): Promise<{
  hits: SearchHit[];
  scanned: number;
  truncated: boolean;
  cancelled: boolean;
}> {
  const addr = toMgmtAddr(transferAddr);
  const MAX_ENTRIES_SCANNED = 100_000;
  const MAX_DEPTH = 16;

  // Default roots = every writable non-placeholder volume.
  let scanRoots: string[];
  if (roots && roots.length > 0) {
    scanRoots = roots;
  } else {
    const volRes = await invoke<{ volumes?: Volume[] }>("ps5_volumes", {
      addr,
    });
    scanRoots = (volRes?.volumes ?? [])
      .filter((v) => v.writable && !v.is_placeholder)
      .map((v) => v.path);
  }

  // Convert glob to regex. `*` → `.*`, `?` → `.`, rest escaped.
  const regex = patternToRegex(pattern);

  const hits: SearchHit[] = [];
  let scanned = 0;
  let truncated = false;
  let cancelled = false;

  const stack: { path: string; depth: number }[] = scanRoots.map((r) => ({
    path: r,
    depth: 0,
  }));

  // Throttle progress callbacks so we don't thrash React state for every
  // entry on huge trees. 100 ms cadence is fast enough for a live
  // feel, slow enough to coalesce bursts from `list_dir` returning
  // dozens of entries per call.
  let lastEmit = 0;
  const maybeEmit = (currentPath: string) => {
    if (!onProgress) return;
    const now = Date.now();
    if (now - lastEmit < 100) return;
    lastEmit = now;
    onProgress({ scanned, hits: hits.length, currentPath });
  };

  while (stack.length > 0) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    if (scanned >= MAX_ENTRIES_SCANNED) {
      truncated = true;
      break;
    }
    const { path, depth } = stack.pop()!;
    if (depth > MAX_DEPTH) continue;
    maybeEmit(path);
    let offset = 0;
    while (true) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      if (scanned >= MAX_ENTRIES_SCANNED) {
        truncated = true;
        break;
      }
      let listing: {
        entries?: Array<{ name?: string; kind?: string; size?: number }>;
        truncated?: boolean;
      };
      try {
        listing = await invoke("ps5_list_dir", {
          addr,
          path,
          offset,
          limit: 256,
        });
      } catch {
        break;
      }
      const entries = listing.entries ?? [];
      if (entries.length === 0) break;
      for (const e of entries) {
        scanned += 1;
        if (!e.name) continue;
        const full = path.endsWith("/")
          ? `${path}${e.name}`
          : `${path}/${e.name}`;
        if (e.kind === "dir") {
          stack.push({ path: full, depth: depth + 1 });
        }
        const size = typeof e.size === "number" ? e.size : 0;
        if (size < minSize) continue;
        if (!regex.test(e.name)) continue;
        hits.push({
          path: full,
          name: e.name,
          size,
          kind: e.kind ?? "unknown",
        });
        if (scanned >= MAX_ENTRIES_SCANNED) {
          truncated = true;
          break;
        }
      }
      if (truncated || cancelled || !listing.truncated) break;
      offset += entries.length;
      maybeEmit(path);
    }
    if (truncated || cancelled) {
      break;
    }
  }
  // Final emit so UI reflects the full count even if we skipped the
  // last throttled update.
  if (onProgress) onProgress({ scanned, hits: hits.length, currentPath: "" });

  return { hits, scanned, truncated, cancelled };
}

function patternToRegex(pattern: string): RegExp {
  if (!pattern.trim()) return /.*/i; // empty pattern matches everything
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const globbed = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${globbed}$`, "i");
}

// ─── Destructive FS ops ─────────────────────────────────────────────────────
//
// All use the mgmt port. The payload enforces a writable-root allowlist
// (/data/**, /user/**, /mnt/ext*/**, /mnt/usb*/**) — other paths return
// a `*_path_not_allowed` error surfaced here as an Error thrown to the UI.

/** A console file operation's route, followed to its end however long it runs (#712): a large
 *  tree takes far longer than one request may stay open. Throws the route's error as the engine
 *  worded it (a code the app words itself stays in front, as through the other transports). */
async function fsLongOp(route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ans = await engineLongPost(getEngineUrl(), route, body);
  if (ans.ok) return ans.body;
  const error = ans.body.error;
  if (typeof error !== "string") throw new Error(`engine HTTP ${ans.status}`);
  const code = ans.body.code;
  // The engine's error code, when it is one (lib/apiError.ts), rides along for humanizeCaught.
  throw errorWithApiCode(typeof code === "string" && WORDED_ERROR_CODES.has(code) ? `${code}: ${error}` : error, code);
}

export async function fsDelete(
  transferAddr: string,
  path: string,
  opId?: number,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await fsLongOp("/api/ps5/fs/delete", { addr, path, op_id: opId ?? 0 });
  notifyPathsGone(transferAddr, [path]);
}

/** Decompress a `.ffpfsc` on the console into the image it holds, beside it (#453). Resolves
 *  when the image is written and checked; follow it with `fsOpStatus(addr, opId)` and stop it
 *  with `fsOpCancel`. Throws "cancelled" when stopped, else the helper's cause
 *  (`fs_unpack_no_space: ...`, `fs_unpack_destination_exists`, ...). */
export async function fsUnpack(
  transferAddr: string,
  path: string,
  opId: number,
): Promise<{ path: string; size: number }> {
  const body = (await fsLongOp("/api/ps5/fs/unpack", { addr: toMgmtAddr(transferAddr), path, op_id: opId })) as {
    path?: string;
    size?: number;
  };
  return { path: body.path ?? "", size: body.size ?? 0 };
}

/** Install the package on the PS5 whose first part is `path` (#1317), without joining it: the
 *  helper hands the parts to the PS5's installer as one file and never changes them. Resolves when
 *  the install ends; follow it with `fsOpStatus(addr, opId)`. `verdict`: `installed`, or
 *  `delivered` when nothing can confirm it (an update, an add-on). Throws the helper's cause
 *  (`pkg_part_missing: <file>`, `pkg_install_already_installed`, `pkg_install_parts_stopped`, …),
 *  or `pkg_install_parts_unsupported` from a helper that is too old. */
export async function pkgInstallParts(
  transferAddr: string,
  path: string,
  opId: number,
  replace = false,
): Promise<{ verdict: string; titleId: string }> {
  const body: Record<string, unknown> = { addr: toMgmtAddr(transferAddr), path, op_id: opId };
  if (replace) body.replace = true;
  const r = await fsLongOp("/api/pkg/install-parts", body);
  return {
    verdict: typeof r.verdict === "string" ? r.verdict : "",
    titleId: typeof r.title_id === "string" ? r.title_id : "",
  };
}

/** Options of {@link fsExtract}. `merge`: write into `dest` although it exists (files already
 *  there are skipped unless `replace`). */
export interface FsExtractOptions {
  password?: string;
  merge?: boolean;
  replace?: boolean;
  /** Top-level entries of the archive put under another name (`to`), or left out (`to` empty):
   *  "Extract here" with Keep both or Skip existing (#891). */
  top?: { from: string; to: string }[];
  /** Delete the archive as it is unpacked (opt-in: it can't be used again). A set of parts goes
   *  part by part, anything else once everything is out. */
  free?: boolean;
}

/** An archive's top-level names, read on the console without extracting anything. */
export interface ExtractListing {
  top: string[];
  /** Those of `top` that are folders. */
  dirs: string[];
  /** More names than the console could report (the rest are not known). */
  more: boolean;
  /** Asked with `free`: how the archive would be deleted as it unpacks (null: the console is
   *  too old to say). */
  free?: FreePlan | null;
}

/** Extract an archive on the console (.zip, .7z, .rar, tar.*, the first volume of a split one)
 *  into the folder `dest` there, by the helper's extractor payload. Follow it with
 *  `fsOpStatus(addr, opId)` and stop it with `fsOpCancel`. Throws "cancelled" when stopped,
 *  else the helper's cause (`fs_extract_password_required`, `fs_extract_no_space: ...`, ...). */
export async function fsExtract(
  transferAddr: string,
  path: string,
  dest: string,
  opId: number,
  opts: FsExtractOptions = {},
): Promise<ExtractResult> {
  const body: Record<string, unknown> = { addr: toMgmtAddr(transferAddr), path, dest, op_id: opId };
  if (opts.password) body.password = opts.password;
  if (opts.merge) body.merge = true;
  if (opts.replace) body.replace = true;
  if (opts.top && opts.top.length > 0) body.top = opts.top;
  if (opts.free) body.free = true;
  // Thousands of files take far longer than a minute (#712): followed to the end, not timed out.
  return toExtractResult(await fsLongOp("/api/ps5/fs/extract", body));
}

/** The top-level names of an archive on the console (`dir` is the folder it would be extracted
 *  into, which must exist): "Extract here" compares them with that folder before it starts. A
 *  helper or engine older than this throws (`fs_extract_list_unsupported`, or the folder refused
 *  as `fs_extract_destination_exists`) and never extracts. */
export async function fsExtractList(
  transferAddr: string,
  path: string,
  dir: string,
  opts: { password?: string; free?: boolean } = {},
): Promise<ExtractListing> {
  const opId = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
  const body: Record<string, unknown> = { addr: toMgmtAddr(transferAddr), path, dest: dir, list: true, op_id: opId };
  if (opts.password) body.password = opts.password;
  if (opts.free) body.free = true;
  const r = await fsLongOp("/api/ps5/fs/extract", body);
  if (r.listed !== true) throw new Error("fs_extract_list_unsupported");
  const names = (v: unknown) =>
    Array.isArray(v) ? v.filter((n): n is string => typeof n === "string" && n !== "") : [];
  return {
    top: names(r.top),
    dirs: names(r.top_dirs),
    more: r.top_more === true,
    ...(opts.free ? { free: toFreePlan(r.free) } : {}),
  };
}

export interface FsDirEntry {
  name: string;
  kind: "file" | "dir" | "unknown";
  size: number;
  /** Last-modified time in seconds since the Unix epoch. Older payloads and
   * stat failures may omit it or return 0. */
  mtime?: number;
}

/** Shallow directory listing. Auto-paginates: the payload caps its
 *  per-frame response at 256 entries regardless of the `limit` we
 *  request (see `payload/src/runtime.c::handle_fs_list_dir`'s
 *  `limit_req > 256` clamp), so callers that need the full listing
 *  of a large dir would otherwise silently see only the first 256.
 *  We loop on the response's `truncated` flag until the payload says
 *  it's exhausted.
 *
 *  Safety cap at 100k entries to bound a runaway/malicious dir. */
export async function fsListDir(
  transferAddr: string,
  path: string,
): Promise<FsDirEntry[]> {
  const addr = toMgmtAddr(transferAddr);
  const PAGE = 256; // matches the payload's hard cap
  const HARD_CAP = 100_000;
  const out: FsDirEntry[] = [];
  let offset = 0;
  for (let i = 0; i < HARD_CAP / PAGE; i++) {
    const res = await invoke<{
      entries?: Array<{
        name?: string;
        kind?: string;
        size?: number;
        mtime?: number;
      }>;
      truncated?: boolean;
    }>("ps5_list_dir", { addr, path, offset, limit: PAGE });
    const page = (res.entries ?? [])
      .filter(
        (
          e,
        ): e is {
          name: string;
          kind?: string;
          size?: number;
          mtime?: number;
        } =>
          typeof e.name === "string" &&
          e.name !== "" &&
          e.name !== "." &&
          e.name !== "..",
      )
      .map((e) => ({
        name: e.name,
        kind: (e.kind === "file" || e.kind === "dir" ? e.kind : "unknown") as
          "file" | "dir" | "unknown",
        size: typeof e.size === "number" ? e.size : 0,
        mtime: typeof e.mtime === "number" ? e.mtime : 0,
      }));
    out.push(...page);
    if (!res.truncated || page.length === 0) break;
    offset += page.length;
    if (out.length >= HARD_CAP) break;
  }
  return out;
}

/** Move on the console. An existing destination is refused (`fs_move_exists`) unless
 *  `overwrite` is set, which only a caller that has asked the user may do: colliding files
 *  are replaced, and folders are merged. */
export async function fsMove(
  transferAddr: string,
  from: string,
  to: string,
  opId?: number,
  overwrite?: boolean,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await fsLongOp("/api/ps5/fs/move", { addr, from, to, op_id: opId ?? 0, overwrite: overwrite ?? false });
  if (from !== to) notifyPathsGone(transferAddr, [from]);
}

export async function fsChmod(
  transferAddr: string,
  path: string,
  mode: string,
  recursive: boolean,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await invoke("ps5_fs_chmod", { req: { addr, path, mode, recursive } });
}

export async function fsMkdir(
  transferAddr: string,
  path: string,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await invoke("ps5_fs_mkdir", { req: { addr, path } });
}

/** True when a console stat, listing or read failed because the path is not there: the helper
 *  answered ENOENT or ENOTDIR (`…_errno_2`, `…_errno_20`). Anything else (a timeout, a busy
 *  helper, a dropped connection, access denied) says nothing about the path. */
export function isPathMissingError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /ENOENT|ENOTDIR|No such file|_errno_(?:2|20)(?!\d)/.test(msg);
}

/** Whether `path` is on the console, asked with FS_STAT. Unlike {@link fsPathExists} it rejects
 *  when the console could not answer, for decisions where "don't know" must not read as "no". */
export async function fsPathPresent(transferAddr: string, path: string): Promise<boolean> {
  try {
    // missing_ok: "not there" is an answer, not an error the engine logs (the Hush check asks
    // every few seconds on consoles without it).
    return (await fetchConsoleStatOrMissing(transferAddr, path)) !== null;
  } catch (e) {
    if (isPathMissingError(e)) return false;
    throw e;
  }
}

/** Best-effort "does this path exist on the PS5?": {@link fsPathPresent}, with every failure read
 *  as `false`. Callers must treat `false` as "best-effort no" rather than a hard guarantee (the
 *  payload's own `fs_copy_dest_exists` check is the real backstop). Anything that acts on a "no"
 *  in a way that can lose data uses `fsPathPresent`.
 *
 *  The answer comes from the filesystem, so on a case-insensitive drive (exFAT) a name that
 *  differs only in case counts as present: that name is taken there. */
export async function fsPathExists(
  transferAddr: string,
  path: string,
): Promise<boolean> {
  const norm = path.replace(/\/+$/, "");
  if (norm === "") return true; // root always exists
  const slash = norm.lastIndexOf("/");
  // No slash at all (e.g. "foo" — relative path) shouldn't reach this
  // helper since callers pass PS5 absolute paths.
  if (slash < 0) return false;
  const basename = norm.slice(slash + 1);
  if (!basename) return false;
  return fsPathPresent(transferAddr, norm).catch(() => false);
}

/** Recursive copy on the PS5. Works across mount points (unlike fsMove,
 *  which is rename()-backed and fails with EXDEV across volumes). The
 *  payload refuses to overwrite an existing `to` — callers should
 *  pre-check via list_dir or be ready to surface a "dest_exists" error. */
/** Copy `from` → `to` on the PS5.
 *
 *  `overwrite` merges into an existing destination: a colliding file is
 *  replaced, a colliding folder is descended into, and anything already in the
 *  destination that the source doesn't mention is left alone. Without it the
 *  payload refuses an existing destination (`fs_copy_dest_exists`) — the right
 *  default until the user has actually been asked. */
export async function fsCopy(
  transferAddr: string,
  from: string,
  to: string,
  opId?: number,
  overwrite = false,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await fsLongOp("/api/ps5/fs/copy", { addr, from, to, op_id: opId ?? 0, overwrite });
}

/** Snapshot the in-flight FS op identified by `opId`. Returns the
 *  payload's bytes_copied/total_bytes/cancel_requested. Used by the
 *  paste loop to drive a per-byte progress bar while fsCopy is
 *  blocked on FS_COPY_ACK. Throws if the op_id is no longer
 *  registered (op finished or never started) — caller should treat
 *  that as "stop polling, the op is done". */
export interface FsOpStatusSnapshot {
  op_id: number;
  kind: string;
  from: string;
  to: string;
  total_bytes: number;
  bytes_copied: number;
  cancel_requested: boolean;
  /** How long nothing has come from the console, in milliseconds. */
  silent_ms?: number;
  /** As on a job: a dump to this computer, between its last byte and its last file. */
  saving?: boolean;
  save_files_left?: number;
  save_files_total?: number;
}

export async function fsOpStatus(
  transferAddr: string,
  opId: number,
): Promise<FsOpStatusSnapshot> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<FsOpStatusSnapshot>("ps5_fs_op_status", {
    req: { addr, op_id: opId },
  });
}

/** Ask the payload to set the cancel flag on op `opId`. The payload's
 *  cp_rf loop checks the flag every 4 MiB, so a multi-GiB copy stops
 *  within ~one disk-IO of the cancel call. Returns true if the op
 *  was running, false if it had already finished — both are fine
 *  outcomes from the caller's POV. */
export async function fsOpCancel(
  transferAddr: string,
  opId: number,
): Promise<boolean> {
  const addr = toMgmtAddr(transferAddr);
  const res = await invoke<{ cancelled: boolean }>("ps5_fs_op_cancel", {
    req: { addr, op_id: opId },
  });
  return res.cancelled;
}

/** Result of a successful FS_MOUNT — the payload echoes where it
 *  mounted the image, which dev node it used, and the filesystem it
 *  chose. `read_only` reflects the mode the payload actually applied
 *  (defaults to false for older payloads that don't echo it).
 *  `reused=true` indicates the payload found this image already
 *  mounted and short-circuited; the rest of the result describes the
 *  pre-existing mount. */
export interface MountResult {
  mount_point: string;
  dev_node: string;
  fstype: string;
  read_only?: boolean;
  reused?: boolean;
  /** Image-layout pre-flight result (added 2.2.32). True when
   *  `<mount_point>/sce_sys/param.json` exists immediately after the
   *  mount — meaning Register/Launch will work. False when the image
   *  was built with an extra top-level folder, or when it isn't a
   *  game image. The mount itself succeeds either way; the UI uses
   *  this to surface a warning before the user clicks Register. Older
   *  payloads (<2.2.32) omit the field; engine defaults to true so
   *  pre-2.2.32 mounts don't trigger false warnings. */
  layout_valid?: boolean;
  /** statfs-reported block size at the resolved mount point (2.2.52+).
   *  0 means the field is missing from the payload response (pre-2.2.52)
   *  or the post-mount statfs failed. Useful when diagnosing UFS images
   *  that mount at the kernel level but read as empty — sector-size /
   *  cluster-size mismatches between the .ffpkg image and the LVD
   *  device tend to surface here as an unexpected value. */
  f_bsize?: number;
  /** statfs-reported preferred I/O block size (2.2.52+). Same diagnostic
   *  purpose as `f_bsize` — useful when the kernel reports a fragment
   *  size for `f_bsize` and the actual I/O block size lives here. */
  f_iosize?: number;
  /** True iff the kernel reports MNT_RDONLY on the resolved mount —
   *  even when the caller passed `readOnly=false` (2.2.52+). Sony's
   *  UFS_DOWNLOAD_DATA image_type forces RO on some firmwares and
   *  this flag lets the UI explain why writes won't land. */
  kernel_ro?: boolean;
}

/** Mount a disk image (.exfat / .ffpkg / .ffpfs) on the PS5 via the
 *  payload's built-in LVD-or-MD attach + nmount pipeline.
 *
 *  Mount-location resolution, in priority:
 *    - `mountPoint` (full path) — new in 2.2.25. Mounts at exactly this
 *      path. Must be under a writable root the payload's
 *      `is_path_allowed` accepts (`/data`, `/mnt/ext*`, `/mnt/usb*`,
 *      `/mnt/ps5upload/*`).
 *    - `mountName` (no slashes) — backward-compat. Mounts at
 *      `/mnt/ps5upload/<mountName>/`.
 *    - both omitted — payload derives a filesystem-safe name from
 *      the image basename and mounts at `/mnt/ps5upload/<derived>/`.
 *
 *  `readOnly=true` mounts the image read-only (added in 2.2.26). The
 *  payload selects the matching LVD attach flag and the matching
 *  nmount third-arg flag (UFS magic 0x10000001 for .ffpkg,
 *  MNT_RDONLY for exfatfs and pfs).
 *
 *  Pre-2.2.25 payloads ignore `mountPoint` and only honor `mountName`.
 *  Pre-2.2.26 payloads ignore `readOnly` and always mount RW. */
export async function fsMount(
  transferAddr: string,
  imagePath: string,
  opts?: { mountName?: string; mountPoint?: string; readOnly?: boolean },
): Promise<MountResult> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<MountResult>("ps5_fs_mount", {
    req: {
      addr,
      image_path: imagePath,
      mount_name: opts?.mountName ?? null,
      mount_point: opts?.mountPoint ?? null,
      read_only: opts?.readOnly ?? null,
    },
  });
}

/** Safely remove a USB drive: the helper unmounts `/mnt/usbN` so it can be unplugged. Without
 *  `force` it rejects with `usb_eject_busy` while anything on the console holds the drive open
 *  (the PS5's own services usually do); `force` unmounts anyway after a flush. Goes through the
 *  engine directly (desktop, browser and Docker alike). */
export async function usbEject(host: string, mountPoint: string, force = false): Promise<void> {
  const res = await engineFetch(`${getEngineUrl()}/api/ps5/usb/eject`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addr: _mgmtAddr(host), mount_point: mountPoint, force }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!res.ok || !body.ok) throw new Error(body.error || `eject failed (${res.status})`);
}

/** Unmount a previously-mounted image. `mountPoint` must be the exact
 *  path returned from `fsMount` — the payload rejects anything outside
 *  `/mnt/ps5upload/`. */
export async function fsUnmount(
  transferAddr: string,
  mountPoint: string,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await invoke("ps5_fs_unmount", { req: { addr, mount_point: mountPoint } });
}

/** Launch a registered title via `sceLncUtilLaunchApp` (re-exposed in
 *  2.2.26). The payload runs a triple-strategy chain — LncUtil with
 *  zeroed param → LncUtil with NULL → SystemServiceLaunchApp fallback —
 *  and surfaces an error containing each return code on failure so a
 *  Library Run-button click that fails has actionable diagnostics
 *  instead of just "didn't launch". The title must already be
 *  registered in the PS5's `app.db`; an unmounted image's title
 *  won't appear there. */
export async function appLaunch(
  transferAddr: string,
  titleId: string,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await invoke("ps5_app_launch", { req: { addr, title_id: titleId } });
}

/** What `appRegister` returns after staging + nullfs-binding a game
 *  folder into `/system_ex/app/<title_id>` and calling Sony's
 *  installer. `used_nullfs` is always true today (reserved for
 *  future variants where staging happens without a bind). */
export interface RegisterResult {
  title_id: string;
  title_name: string;
  used_nullfs: boolean;
}

/** Stage + register a game folder so the PS5 XMB picks it up
 *  (re-exposed in 2.2.26). `srcPath` must be a directory containing
 *  `sce_sys/param.json` or `sce_sys/param.sfo`. Works for folders
 *  on `/data`, `/mnt/ext*`, `/mnt/usb*`, AND content inside a mounted
 *  `/mnt/ps5upload/<name>/`. Idempotent — calling twice on the same
 *  source path is a no-op.
 *
 *  `opts.patchDrmType=true` (added in 2.2.26) rewrites the source
 *  `sce_sys/param.json`'s `applicationDrmType` to `"standard"`
 *  before staging — needed when a PSN-extracted dump ships with
 *  `"PSN"` or `"disc"` and the PS5 launcher rejects it with a DRM
 *  error. **Modifies the user's source file in place** (no temp
 *  + rename — most PS5 mounted-image filesystems reject cross-FS
 *  rename), so it's opt-in. The patch is no-op when the existing
 *  value is already `"standard"`. */
export async function appRegister(
  transferAddr: string,
  srcPath: string,
  opts?: { patchDrmType?: boolean },
): Promise<RegisterResult> {
  const addr = toMgmtAddr(transferAddr);
  // #884: never over a game the PS5's own installer installed (the helper refuses too, from
  // 12.6.16; this keeps an older helper from rewriting that game's install record).
  const installed = await consoleInstallOfSource(transferAddr, srcPath);
  if (installed) throw new ConsoleInstallRefusal("register", installed);
  return invoke<RegisterResult>("ps5_app_register", {
    req: {
      addr,
      src_path: srcPath,
      patch_drm_type: opts?.patchDrmType ?? null,
    },
  });
}

/** #884: the PS5 installer's own install of the title a game folder carries (its
 *  sce_sys/param.json), or null. A folder without a readable param.json (a param.sfo game) is
 *  left to the helper's own check. Rejects when the console could not say whether the game is
 *  installed. */
export async function consoleInstallOfSource(
  transferAddr: string,
  srcPath: string,
): Promise<ConsoleInstall | null> {
  let titleId: string | null = null;
  try {
    const r = await fsReadPreview(
      toMgmtAddr(transferAddr),
      `${srcPath.replace(/\/+$/, "")}/sce_sys/param.json`,
      64 * 1024,
    );
    if (r.base64) {
      const bin = atob(r.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      titleId = titleIdFromParamJson(new TextDecoder().decode(bytes));
    }
  } catch {
    return null;
  }
  if (!titleId) return null;
  return findConsoleInstall({ exists: (p) => fsPathPresent(transferAddr, p) }, titleId);
}

/** #884: the PS5 installer's own install of `titleId`, or null. Rejects when the console could
 *  not say. */
export function consoleInstallOfTitle(
  transferAddr: string,
  titleId: string,
): Promise<ConsoleInstall | null> {
  return findConsoleInstall({ exists: (p) => fsPathPresent(transferAddr, p) }, titleId);
}

/** What an uninstall left behind. */
export interface UnregisterResult {
  /** The PS5 accepted the uninstall, but the title's folders were still there when the helper
   *  looked (a large game can take minutes). Keep it listed and refresh. False from a helper
   *  older than 7.1.6, which did not check. */
  stillPresent: boolean;
  /** The helper could not read app.db (what the home screen draws): the removal is not
   *  confirmed (#879). `stillPresent` is true with it. */
  unverified: boolean;
  /** ShadowMount+ registered the title from a disk image: it puts the title back on its next
   *  scan while that image is in one of its scan folders (#879). */
  shadowMount: boolean;
  /** That image, when the helper named one. */
  image: string | null;
  /** Asked to delete the source: it was deleted. */
  sourceDeleted?: boolean;
  /** Asked to delete the source and it was kept: why (`uninstall_not_finished`,
   *  `unmount_failed: ...`, the delete's error, or `engine_too_old`). */
  sourceError?: string | null;
}

/** Reverse of `appRegister` (tears down our nullfs at `/system_ex/app/<titleId>`), and the
 *  uninstall of a package install: both end in Sony's AppUninstall.
 *
 *  Rejects when the PS5 refused (#476). A 7.1.6 helper reports that as an error; an older one
 *  acknowledged it with `sony_uninstall_refused`, and the app used to drop the game from its
 *  list until the next refresh brought it back. */
export async function appUnregister(
  transferAddr: string,
  titleId: string,
  /** `registrationOnly`: a folder or image row taking its own registration off (#884). A game
   *  the PS5's installer installed under the same title id is then refused, by the app and by a
   *  12.6.16+ helper, instead of uninstalled. The game page's Uninstall leaves it off.
   *  `deleteSource`: also delete this folder or disk image once the uninstall succeeded (the
   *  `path` {@link appUninstallSource} named); registration-only then. */
  opts?: { registrationOnly?: boolean; deleteSource?: string },
): Promise<UnregisterResult> {
  const addr = toMgmtAddr(transferAddr);
  if (opts?.deleteSource) {
    // Deleting a big folder runs for minutes: followed past any one request's limit (#712).
    const ans = await engineLongPost(getEngineUrl(), "/api/ps5/app/unregister", {
      addr,
      title_id: titleId,
      registration_only: true,
      delete_source: opts.deleteSource,
    });
    if (!ans.ok) {
      const error = ans.body.error;
      throw new Error(typeof error === "string" ? error : `engine HTTP ${ans.status}`);
    }
    const b = ans.body as {
      sony_uninstall_refused?: boolean;
      sony_uninstall_rc?: string;
      still_present?: boolean | null;
      unverified?: boolean | null;
      source_deleted?: boolean;
      source_error?: string | null;
    };
    if (b.sony_uninstall_refused && b.still_present !== false) {
      throw new Error(`uninstall_refused:${b.sony_uninstall_rc ?? "unknown"}`);
    }
    if (b.source_deleted) notifyPathsGone(transferAddr, [opts.deleteSource]);
    return {
      stillPresent: b.still_present === true,
      unverified: b.unverified === true,
      shadowMount: false,
      image: null,
      // An engine without delete_source answers without these: the source was kept.
      sourceDeleted: b.source_deleted === true,
      sourceError: b.source_deleted === true ? null : (b.source_error ?? "engine_too_old"),
    };
  }
  if (opts?.registrationOnly) {
    const installed = await findConsoleInstall(
      { exists: (p) => fsPathPresent(transferAddr, p) },
      titleId,
    );
    if (installed) throw new ConsoleInstallRefusal("unregister", installed);
  }
  const res = await invoke<{
    ok?: boolean;
    error?: string | null;
    sony_uninstall_refused?: boolean;
    sony_uninstall_rc?: string;
    still_present?: boolean | null;
    unverified?: boolean | null;
    managed_by?: string | null;
    image?: string | null;
  } | null>("ps5_app_unregister", {
    req: opts?.registrationOnly
      ? { addr, title_id: titleId, registration_only: true }
      : { addr, title_id: titleId },
  });
  if (res) assertOk(res, "Uninstall");
  // A 7.1.6 helper that tore down our own folder registration reports Sony's refusal with
  // still_present:false: the title is gone, so that is not a failure.
  if (res?.sony_uninstall_refused && res.still_present !== false) {
    throw new Error(`uninstall_refused:${res.sony_uninstall_rc ?? "unknown"}`);
  }
  return {
    stillPresent: res?.still_present === true,
    unverified: res?.unverified === true,
    shadowMount: res?.managed_by === "shadowmount",
    image: res?.image || null,
  };
}

/** What an Uninstall can also delete (`GET /api/ps5/app/uninstall-source`): the folder or disk
 *  image a registered game plays from, with its size. `offer` false (with `reason`) when there is
 *  nothing to ask: a package install, a system title, a ShadowMount+ title, a source already
 *  gone, or one that is not safe to delete. */
export interface UninstallSource {
  offer: boolean;
  reason?: string;
  kind?: "folder" | "image";
  path?: string;
  mount_point?: string;
  bytes?: number;
  /** The folder walk stopped early: `bytes` is at least that much. */
  size_partial?: boolean;
}

/** Read {@link UninstallSource}. An engine without the route, or any failure, reads as nothing
 *  to offer: the Uninstall is then the plain one. */
export async function appUninstallSource(transferAddr: string, titleId: string): Promise<UninstallSource> {
  try {
    const q = `addr=${encodeURIComponent(toMgmtAddr(transferAddr))}&title_id=${encodeURIComponent(titleId)}`;
    const res = await engineFetch(`${getEngineUrl()}/api/ps5/app/uninstall-source?${q}`, {
      timeoutMs: 120_000,
    });
    if (!res.ok) {
      await discardBody(res);
      return { offer: false, reason: "unreadable" };
    }
    const body = (await res.json()) as UninstallSource;
    return body && typeof body.offer === "boolean" ? body : { offer: false, reason: "unreadable" };
  } catch {
    return { offer: false, reason: "unreadable" };
  }
}

// ─── Hardware monitoring ──────────────────────────────────────────────
// Hardware monitoring — HW_INFO / HW_TEMPS / HW_POWER. Static info
// is cached server-side forever; live sensors have a 1s payload
// cache and a stricter 5s throttle on the power API.

export interface HwInfo {
  model: string;
  serial: string;
  has_wlan_bt: boolean;
  has_optical_out: boolean;
  hw_model: string;
  hw_machine: string;
  os: string;
  ncpu: number;
  /** bytes */
  physmem: number;
  /** Sony's packed firmware version word read via kernel R/W. 0
   *  when unavailable on the payload's current loader (no kstuff
   *  → no kernel R/W). When non-zero this is more precise than the
   *  parsed kern.version string — distinguishes FW points within
   *  a family (9.60 vs 9.6010). Added 2.13.0 via the
   *  ps5-payload-sdk 2026-05 update. */
  kernel_fw_version: number;
}

export interface HwTemps {
  /** Set when only the basic temperatures could be read: why the full read failed. */
  extended_error?: string;
  /** celsius */
  cpu_temp: number;
  /** celsius */
  soc_temp: number;
  /** M.2 NVMe expansion slot temp (celsius). 0 = no drive installed. */
  m2_temp: number;
  /** A fixed REFERENCE clock the system reports (800 MHz on every console
   *  measured), not the speed the cores run at. */
  cpu_freq_mhz: number;
  /** GPU (graphics) clock in MHz from the SoC's power controller. Read only
   *  with `clocks`; `0` = not read, unsupported or out of range. */
  soc_clock_mhz: number;
  /** milliwatts */
  soc_power_mw: number;
  /** Average CPU usage across cores, 0–100. `-1` = unavailable (basic
   *  read, or the API isn't exported on this firmware). Populated only by
   *  an extended ("Read sensors") read. */
  cpu_usage_pct: number;
  /** Where `cpu_usage_pct` came from: "all" (the system's usage call), "idle"
   *  (the idle threads' run times over a short window), "none" (nothing this
   *  time), "unsupported" (the helper stopped trying until it restarts). Absent
   *  on a basic read or from an older engine/helper. */
  cpu_usage_src?: "all" | "idle" | "none" | "unsupported" | "";
  /** Current fan duty, 0–100 (approximate). `-1` = unavailable. Extended
   *  read only. */
  fan_duty_pct: number;
  /** Raw Sony "basic product shape" code (distinguishes hardware
   *  families). `-1` = unavailable. The model string stays the primary
   *  identifier; this is a cross-check. Extended read only. */
  product_shape: number;
  /** User-pinned fan threshold in °C. `0` = no custom threshold (firmware
   *  default). A positive value means a permanent fan speed is active and
   *  put back within about 2 s whenever the system resets it. Always present
   *  (even on basic read). */
  fan_pinned_c: number;
  /** The temperature the fan controller is working to now, read back from the console
   *  (°C). `-1` = not reported (an older helper) or unreadable. */
  fan_target_c?: number;
  /** The console's own value, as it was before ps5upload first changed it (°C). `0` =
   *  never seen. 91 on FW 13.60. */
  fan_stock_c?: number;
  /** Targets the helper put back after the system reset them (a game starting or closing),
   *  this helper session. Absent from an older helper. */
  fan_restores?: number;
  /** Seconds since the last of those; `-1` = never. */
  fan_last_restore_s?: number;
  /** The guard keeping the pinned target: "off" (nothing pinned), "ok", or "failing" (its writes
   *  kept failing, so the console's own control is in charge until the next set). "" from an
   *  older helper. */
  fan_guard?: "off" | "ok" | "failing" | "";
  /** The fan controller's filtered temperature (°C, one decimal), null when unreadable. */
  fan_filtered_c?: number | null;
  /** Where the clocks came from: "mp1" (read; while the driver is busy, the last values
   *  or zeros), "unsupported" (the console refused the read; the helper doesn't try again
   *  until it restarts), "" (not asked for, or an older helper/engine). */
  gpu_clock_src?: "mp1" | "unsupported" | "";
  /** The power controller's read has not come back (seen while a game runs). */
  mp1_busy?: boolean;
  /** The eight CPU cores' clocks in MHz (the power controller's P-state
   *  figure); `0` = unknown. Empty unless read with `clocks`. */
  cpu_core_mhz?: number[];
  /** Lowest / highest known core clock, `0` when none is known. */
  cpu_core_mhz_min?: number;
  cpu_core_mhz_max?: number;
  /** How the measured clocks came: "add_chain" (timed on the console), "unsupported", or ""
   *  (not asked for, or an older helper/engine). */
  cpu_measure_src?: "add_chain" | "unsupported" | "";
  /** The measuring read has not come back (seen while a game runs). */
  measure_busy?: boolean;
  /** The clock each core really ran at while busy (MHz), indexed like cpu_core_mhz; 0 = not
   *  measured (the game cores are not open to the helper). */
  cpu_core_measured_mhz?: number[];
  /** How the last CPU temperature read went: Sony's return code ("0x00000000" is success),
   *  "fault", "missing", "range" or "none". Says why cpu_temp is 0. null from an older helper. */
  cpu_temp_rc?: string | null;
  /** The same for the SoC temperature. */
  soc_temp_rc?: string | null;
  /** How long the last read of the basic sensors took (ms); with `stale`, how long the read still
   *  running has taken so far. null from an older helper. */
  read_ms?: number | null;
  /** Another request's read was still running, so these are the last values it had. */
  stale?: boolean;
}

export interface HwPower {
  operating_time_sec: number;
  operating_time_hours: number;
  operating_time_minutes: number;
  /** When the console booted, seconds since the epoch on the console's own clock (compare
   *  with file times there); 0 or absent from an older helper. */
  boot_time_sec?: number;
  boot_count: number;
  power_consumption_mw: number;
  /** System load average (1, 5, 15 minute windows). Same shape as
   *  BSD/Linux: 0.00 = idle, 1.00 per logical core = fully loaded.
   *  Negative value means the kernel didn't return a reading on
   *  this firmware (treat as "unavailable" in the UI). Added 2.13.0
   *  via the SDK's `getloadavg()` from the 2026-05 update. */
  load_avg_1m: number;
  load_avg_5m: number;
  load_avg_15m: number;
}

export async function fetchHwInfo(transferAddr: string): Promise<HwInfo> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<HwInfo>("ps5_hw_info", { addr });
}

/** Read live sensors. `extended` (default false) selects the on-demand
 *  telemetry — SoC power, CPU usage, fan duty, product shape. Pass `true`
 *  only from an explicit user action ("Read sensors"); the Dashboard's
 *  auto-poll must call this WITHOUT extended so its 5s tick only ever
 *  triggers the basic, always-safe read on the payload. `clocks` (default
 *  false) also reads the GPU and per-core CPU clocks from the SoC's power
 *  controller: the Hardware screen's Read sensors click only. */
export async function fetchHwTemps(
  transferAddr: string,
  extended = false,
  clocks = false,
): Promise<HwTemps> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<HwTemps>("ps5_hw_temps", { addr, extended, clocks });
}

export async function fetchHwPower(transferAddr: string): Promise<HwPower> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<HwPower>("ps5_hw_power", { addr });
}

/** The internal drive as its filesystem counts it (`statfs` on `/user`, `/system_data` and
 *  `/system_ex`; added in 2.2.26). NOT the PS5's Settings > Storage figures: that screen can
 *  show a smaller drive and much less free space (#944: 175 GB here, 71 GB there, on one 2 TB
 *  console), by a rule not known here. `user_free_bytes` is `/user`'s free space for a writer, with
 *  `user_reserved_bytes` (what the filesystem holds back) already left out: never subtract it
 *  again. `total/free/used_bytes` are the three partitions together, so `free_bytes` counts
 *  system-partition space nothing can be copied into. Distinct from `fetchVolumes`, which
 *  returns per-volume detail. */
export interface HwStorage {
  total_bytes: number;
  free_bytes: number;
  used_bytes: number;
  reserved_bytes: number;
  user_total_bytes: number;
  user_free_bytes: number;
  user_reserved_bytes: number;
  system_data_total_bytes: number;
  system_data_free_bytes: number;
  system_ex_total_bytes: number;
  system_ex_free_bytes: number;
}

export async function fetchHwStorage(transferAddr: string): Promise<HwStorage> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<HwStorage>("ps5_hw_storage", { addr });
}

/** One physical disk on `/dev/daN`. Optional fields are absent when the
 *  drive doesn't support that capability or the read failed. */
export interface DriveSensor {
  device: string;
  size_bytes: number;
  ident?: string;
  /** Celsius. Absent if the drive doesn't support LOG SENSE temp. */
  temp_c?: number;
  /** Negative error code from the SCSI LOG SENSE attempt. */
  temp_err?: number;
  fs_total_bytes?: number;
  fs_used_bytes?: number;
  fs_free_bytes?: number;
  mount_point?: string;
  access_denied?: boolean;
  /** Every mounted partition of the disk. The `fs_*` and `mount_point` fields above are the first
   *  of them only. Absent from a helper before this list, and for a drive with nothing mounted. */
  partitions?: DrivePartition[];
}

/** One mounted partition of a `DriveSensor`, as the console's mount table has it. */
export interface DrivePartition {
  /** `/mnt/usb1` */
  mount_point: string;
  /** The partition's device: `/dev/da1p2`. */
  mount_from: string;
  /** The filesystem as the console names it: `exfatfs`. */
  fs_type: string;
  fs_total_bytes: number;
  fs_used_bytes: number;
  /** What a writer can take. */
  fs_free_bytes: number;
}

/** A fixed-storage partition (internal SSD, M.2 expansion). */
export interface FixedStorageEntry {
  label: string;
  fs_total_bytes: number;
  fs_used_bytes: number;
  fs_free_bytes: number;
}

export interface DriveSensorList {
  drives: DriveSensor[];
  storage: FixedStorageEntry[];
}

/** Read drive temperatures and filesystem usage for all `/dev/daN` disks.
 *  Also returns fixed-storage summaries (internal SSD + M.2 expansion). */
export async function fetchDriveSensors(
  transferAddr: string,
): Promise<DriveSensorList> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<DriveSensorList>("ps5_hw_drive_sensors", { addr });
}

// ─── LAN discovery (mDNS-SD + TCP probe) ──────────────────────────────
// Backed by `discover_ps5` in the Rust command layer. Single one-shot
// browse — the renderer triggers it from the Connection screen's "Find
// PS5s" button. Returns candidates sorted by confidence so the UI can
// render them without re-sorting; the first row is the best guess.

export interface DiscoveredHost {
  ip: string;
  hostname: string | null;
  /** All IPv4/IPv6 addresses we observed for this host. The `ip` field
   *  is the best one to type into the host input; `all_ips` is shown
   *  as a tooltip / "Use alternate" affordance for dual-homed PS5s. */
  all_ips: string[];
  /** mDNS service types observed (without the trailing `.local`). */
  services: string[];
  /** :9021 reachable — the universal payload-loader port. */
  loader_port_open: boolean;
  /** The helper's AVA1 port (9120) is reachable — our own payload is already running here. */
  payload_port_open: boolean;
  /** 0-100 score; see core discover.rs::confidence for weights. */
  confidence: number;
  /** Pre-computed `confidence >= 50` so the renderer doesn't repeat
   *  the threshold value. UI shows a green badge when true. */
  likely_ps5: boolean;
  /** What the PS5 said of itself when it was asked (`askConsoles`). */
  power?: "awake" | "rest";
  /** The PS5's own id in discovery, the same at every address. */
  host_id?: string;
}

export interface DiscoverResult {
  ok: boolean;
  candidates: DiscoveredHost[];
  scanned_ms: number;
  browsed_services: string[];
  /** Present only on init failure (e.g., mDNS daemon refused to start
   *  because something else holds the port). UI shows it inline. */
  error?: string;
  /** Set when the engine runs in a container that cannot see the home network. */
  note?: string;
}

/** Browse the LAN for PS5 candidates via mDNS-SD + TCP probe.
 *  `timeoutSecs` is clamped to [1, 10] on the Rust side; default 3s.
 *  `askConsoles` asks the PS5s themselves too (a broadcast): it finds one with no helper, awake
 *  or in rest mode. Only for a search the person opened or pressed. */
export async function discoverPs5(
  timeoutSecs?: number,
  askConsoles = false,
): Promise<DiscoverResult> {
  return invoke<DiscoverResult>("discover_ps5", {
    timeoutSecs: timeoutSecs ?? null,
    askConsoles,
  });
}

// ─── Payload Library (curated catalogue + GitHub fetch) ───────────────
// Backed by `ps5upload-core`'s payload_library. Three primitives:
//   - catalogue: static list of supported payloads
//   - release: fetch latest GitHub release (cached on disk)
//   - inventory + download: manage the on-disk cache the Send and
//     USB-autoloader flows both consume

export interface PayloadInfo {
  id: string;
  display_name: string;
  role: string;
  description: string;
  repo_owner: string;
  repo_name: string;
  on_console_marker_path: string | null;
  process_name_hint: string | null;
  ports: number[];
  autoload_priority: number;
  autoload_delay_ms: number;
  homepage: string;
  /** True for a user-added custom repo (#93) — the UI badges it and shows a
   *  Remove control. Undefined/false for curated catalogue entries. */
  is_custom?: boolean;
  /** The file name a download is cached and stored in Payload Manager under
   *  (`shadowmountplus.elf`); empty for a custom repo. Older engines omit it. */
  file_name?: string;
  /** The payload source (#829) it came from. Absent otherwise. */
  source_id?: string;
  source_name?: string;
}

export interface PayloadReleaseInfo {
  payload_id: string;
  tag: string;
  name: string;
  body: string;
  published_at: string;
  html_url: string;
  picked_asset_url: string;
  picked_asset_name: string;
  picked_asset_size: number;
  /** True when GitHub/Gitea marked this release a pre-release. The UI
   *  badges it "pre-release" so a user picking a version knows it may
   *  be unstable (payload dev moves fast). */
  prerelease?: boolean;
  cached_age_secs: number;
  /** Present when the response came from cache because the live
   *  fetch failed (network down, GitHub rate-limited, 5xx outage,
   *  malformed body). UI should render a banner so the user knows
   *  the data is potentially stale and what went wrong, instead of
   *  silently presenting "old data as if fresh". Omitted (undefined)
   *  when the fetch succeeded. Mirrors sonicloader's `refreshError`
   *  field — see core `payload_library::ReleaseInfo`. */
  refresh_error?: string;
}

export interface PayloadLocalEntry {
  payload_id: string;
  version: string;
  /** The release file it was downloaded as; "" or absent when not known. */
  file_name?: string;
  path: string;
  size: number;
  mtime: number;
}

export async function payloadsCatalog(): Promise<PayloadInfo[]> {
  return invoke<PayloadInfo[]>("payloads_catalog");
}

export async function payloadsRelease(
  id: string,
  forceRefresh = false,
): Promise<PayloadReleaseInfo> {
  return invoke<PayloadReleaseInfo>("payloads_release", {
    id,
    forceRefresh,
  });
}

/** List ALL releases for a catalogue payload (newest first) so the user
 *  can pick a specific version — pin a known-good build or downgrade when
 *  the latest is unstable. Each entry is a full `PayloadReleaseInfo`
 *  (same shape as `payloadsRelease`), so the chosen one's
 *  `html_url` links to that release's page. */
export async function payloadsReleases(
  id: string,
  forceRefresh = false,
): Promise<PayloadReleaseInfo[]> {
  return invoke<PayloadReleaseInfo[]>("payloads_releases", {
    id,
    forceRefresh,
  });
}

export async function payloadsLocalInventory(): Promise<PayloadLocalEntry[]> {
  return invoke<PayloadLocalEntry[]>("payloads_local_inventory");
}

/** A payload list added by its address (#829), Payload Manager's "Payload Sources" format. */
export interface PayloadSourceInfo {
  id: string;
  url: string;
  name: string;
  /** Payloads shown from it. */
  payloads: number;
  /** Left out: no SHA-256, a file off github.com and the list's site, or malformed. */
  skipped: number;
  /** Left out because the catalogue already has them. */
  already_listed: number;
  cached_age_secs?: number;
  /** The last refresh failed: why. The previous copy is still used. */
  error?: string;
}

export async function payloadsSources(): Promise<PayloadSourceInfo[]> {
  return invoke<PayloadSourceInfo[]>("payloads_sources");
}

export async function payloadsRemoveSource(id: string): Promise<boolean> {
  return invoke<boolean>("payloads_remove_source", { id });
}

export async function payloadsLocalPath(id: string): Promise<string | null> {
  return invoke<string | null>("payloads_local_path", { id });
}

// ─── ShadowMount+ awareness (read-only) ───────────────────────────────

export interface SmpMountedImage {
  mount_point: string;
  derived_name: string;
}

export interface SmpStatus {
  installed: boolean;
  running: boolean;
  config_ini: string | null;
  autotune_ini: string | null;
  debug_log_tail: string | null;
  mounted_images: SmpMountedImage[];
  errors: string[];
  /** SMP's own version from its HTTP API (1.7beta8+); absent when the API doesn't answer. */
  version?: string | null;
  /** Which mounter runs on the console (an engine older than this field leaves it out). */
  mounter?: Mounter;
  /** Kraken Mount on the console; absent from an older engine. */
  kraken?: KrakenStatus;
}

/** Which mounter runs on a console. `unknown`: the process list could not be read and no
 *  mounter's API answered. `both`: ShadowMount+ and Kraken Mount at once, which must not be. */
export type Mounter = "none" | "shadowmount" | "kraken" | "both" | "unknown";

/** One game in Kraken Mount's library. */
export interface KrakenGame {
  title_id: string;
  title_name: string;
  /** The `.pkg` file or game folder it mounts from. */
  path: string;
  /** `pkg` or `folder`. */
  kind: string;
  /** A folder's packing: `plain`, `zstd`, `lz4`. */
  packing?: string | null;
  /** `pending`, `checking`, `building`, `ready`, `error` or `duplicate`. */
  status: string;
  error?: string | null;
}

export interface KrakenStatus {
  /** /data/krakenmount exists: it has run on this console. */
  installed: boolean;
  running: boolean;
  /** Its API answers from this computer: rescan and remove work. */
  api: boolean;
  version: string | null;
  /** `kstuff` or `shadowmount` while it waits for one to start or stop. */
  waiting: string | null;
  games: KrakenGame[];
  /** Titles it has put on the home screen. */
  title_ids: string[];
  /** Its AMPR runtime: kind `bundled`, `downloaded`, `hand` (the user's own), `missing`. */
  ampr: { kind: string; version?: string | null } | null;
  settings: { inject_ampr: boolean; ampr_auto_update: boolean; scan_paths: string[] };
  /** The folders it scans (one level deep). */
  scan_roots: string[];
  errors: string[];
}

/** SMP status snapshot. `addr` is the management-port address. */
export async function smpStatus(addr: string): Promise<SmpStatus> {
  return normalizeSmpStatus(await invoke<Partial<SmpStatus> | null>("smp_status", { addr }));
}

/** The mounter snapshot with its lists always present: a partial answer (an older engine, a
 *  proxy, a stand-in) must not crash the game page, which reads `errors` and
 *  `mounted_images` directly. */
export function normalizeSmpStatus(s: Partial<SmpStatus> | null | undefined): SmpStatus {
  const v = s ?? {};
  return {
    ...v,
    installed: v.installed === true,
    running: v.running === true,
    config_ini: v.config_ini ?? null,
    autotune_ini: v.autotune_ini ?? null,
    debug_log_tail: v.debug_log_tail ?? null,
    mounted_images: Array.isArray(v.mounted_images) ? v.mounted_images : [],
    errors: Array.isArray(v.errors) ? v.errors : [],
    kraken: v.kraken
      ? {
          ...v.kraken,
          games: Array.isArray(v.kraken.games) ? v.kraken.games : [],
          title_ids: Array.isArray(v.kraken.title_ids) ? v.kraken.title_ids : [],
        }
      : v.kraken,
  };
}

/** Ask the console's mounter (ShadowMount+, retry counters cleared; or Kraken Mount) to scan
 *  again now. */
export async function smpRescan(addr: string): Promise<void> {
  await invoke<unknown>("smp_rescan", { addr });
}

/** Remove a game Kraken Mount mounts, as its own page does: off the home screen AND its source
 *  (`path`, the `.pkg` or game folder it lists for the title) deleted. `addr` is the
 *  management-port address. */
export async function krakenRemove(addr: string, titleId: string, path: string): Promise<void> {
  await invoke<unknown>("kraken_remove", { addr, titleId, path });
}

// ─── ShadowMount+ edit sessions ───────────────────────────────────────
//
// ShadowMount+ mounts every image it manages READ-ONLY and re-attaches any
// image whose mount disappears within one scan sweep (~15 s), so an image it
// owns cannot simply be unmounted and re-mounted read-write. Editing one means
// moving it out of SMP's scan folders for the duration, which is what a
// "checkout" is. The move is journalled on the console so a session
// interrupted by a crash or a reboot can still be finished — otherwise the
// user's game is left sitting somewhere ShadowMount+ can't see it.

/** An image currently checked out for editing. At most one per console. */
export interface SmpCheckout {
  /** Where the image lives right now (the staging folder). */
  staged_path: string;
  /** Where it goes back to when the edit session finishes. */
  original_path: string;
  /** Where it is mounted read-write. */
  mount_point: string;
  /** Title id, when known. Empty otherwise. */
  title_id: string;
  started_at_ms: number;
}

export interface SmpCheckoutBeginResult {
  checkout: SmpCheckout;
  mount: MountResult;
}

/** Null when nothing is checked out on this console. */
export async function smpCheckoutStatus(
  transferAddr: string,
): Promise<SmpCheckout | null> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpCheckout | null>("smp_checkout_status", { addr });
}

/** Check `imagePath` out of ShadowMount+ and mount it read-write at
 *  `mountPoint`. Slow — it waits for ShadowMount+'s scan sweep to release its
 *  own mount, which is up to `scan_interval_seconds` (15 s by default). */
export async function smpCheckoutBegin(
  transferAddr: string,
  imagePath: string,
  mountPoint: string,
  titleId = "",
): Promise<SmpCheckoutBeginResult> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpCheckoutBeginResult>("smp_checkout_begin", {
    addr,
    imagePath,
    mountPoint,
    titleId,
  });
}

/** Unmount the edited image and put it back where ShadowMount+ will find it.
 *  ShadowMount+ re-mounts and re-registers it on its next sweep. */
export async function smpCheckoutFinish(
  transferAddr: string,
): Promise<SmpCheckout> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpCheckout>("smp_checkout_finish", { addr });
}

export interface SmpImageRwSession {
  title_id: string;
  image_path: string;
  temporary_path: string;
  mount_point: string;
  restore_root_mode: string | null;
  started_at_ms: number;
}

export async function smpImageRwStatus(
  transferAddr: string,
): Promise<SmpImageRwSession | null> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpImageRwSession | null>("smp_image_rw_status", { addr });
}

export async function smpImageRwBegin(
  transferAddr: string,
  titleId: string,
): Promise<SmpImageRwSession> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpImageRwSession>("smp_image_rw_begin", { addr, titleId });
}

export async function smpImageRwFinish(
  transferAddr: string,
): Promise<SmpImageRwSession> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpImageRwSession>("smp_image_rw_finish", { addr });
}

// ─── USB autoloader wizard ────────────────────────────────────────────

export interface UsbDrive {
  path: string;
  label: string;
  free_bytes: number;
  total_bytes: number;
  /** A drive built into the computer (macOS says so): listed last and marked. */
  internal?: boolean;
}

export interface AutoloaderInstallResult {
  written: string[];
  autoload_txt: string;
  skipped: string[];
}

export async function usbListRemovable(): Promise<UsbDrive[]> {
  return invoke<UsbDrive[]>("usb_list_removable");
}

export async function usbAutoloaderInstall(req: {
  drive_path: string;
  payload_ids: string[];
  include_ps5upload?: boolean;
  /** Payload files on this computer (.elf / .bin) to put on the stick too. */
  local_files?: string[];
}): Promise<AutoloaderInstallResult> {
  return invoke<AutoloaderInstallResult>("usb_autoloader_install", { req });
}

// ─── Game metadata healing ────────────────────────────────────────────

export interface HealOutcome {
  file: string;
  status:
    | "copied"
    | "already_present"
    | "missing_from_source"
    | "skipped_no_source"
    | "error";
  error: string | null;
}

export interface HealResult {
  title_id: string;
  appmeta_dir: string;
  source_dir: string;
  outcomes: HealOutcome[];
  copied: number;
  already_present: number;
  errors: number;
}

/** Restore missing /user/appmeta/<TID>/ files (icon0.png, param.json,
 *  snd0.at9) from the game source's sce_sys/. Idempotent — files
 *  already in /user/appmeta/<TID>/ are left untouched. `addr` is the
 *  management-port address. */
export async function healAppmeta(
  addr: string,
  titleId: string,
  sourcePath: string,
): Promise<HealResult> {
  return invoke<HealResult>("heal_appmeta", {
    addr,
    titleId,
    sourcePath,
  });
}

// ─── Local .ffpkg inspector (UFS2 reader) ─────────────────────────────

export interface FfpkgRootEntry {
  name: string;
  kind: "dir" | "file" | "link" | "other";
  size: number;
}

export interface FfpkgInspection {
  /** Total bytes per the UFS2 superblock (block_count × block_size). */
  image_bytes: number;
  block_size: number;
  fragment_size: number;
  /** Volume label from the superblock (usually empty for PS5 .ffpkg). */
  volume_name: string;
  /** True when sce_sys/ folder is present at root. */
  has_sce_sys: boolean;
  /** PARAM.SFO TITLE_ID (e.g. "CUSA12345") if found. */
  title_id: string | null;
  /** PARAM.SFO TITLE (game name). */
  title: string | null;
  /** PARAM.SFO CATEGORY ("gd"=game, "gp"=patch, "gc"=add-on, ...). */
  category: string | null;
  root_entries: FfpkgRootEntry[];
  warnings: string[];
}

/** Inspect a UFS2 image (.ffpkg / .ufs) locally — no PS5 needed.
 *  Reads the superblock, lists root entries, parses sce_sys/param.sfo
 *  if present. Cheap (~100ms typical) regardless of image size. */
export async function ffpkgInspect(path: string): Promise<FfpkgInspection> {
  return invoke<FfpkgInspection>("ffpkg_inspect", { path });
}

export interface FfpkgExtractResult {
  file_count: number;
  bytes_written: number;
  /** First 32 paths written. Useful for renderer "wrote N files" with
   *  a "show files" expander. */
  sample_paths: string[];
}

/** Extract a file or subtree from a local .ffpkg to a local dir.
 *  `innerPath` is slash-separated; empty string means the whole image
 *  root. Read-only on the image. */
export async function ffpkgExtract(
  ffpkgPath: string,
  innerPath: string,
  destDir: string,
): Promise<FfpkgExtractResult> {
  return invoke<FfpkgExtractResult>("ffpkg_extract", {
    ffpkgPath,
    innerPath,
    destDir,
  });
}

// ─── PS5 power control (reboot/shutdown/standby/tick) ─────────────────

export interface PowerControlAck {
  ok: boolean;
  action?: string;
  err?: string;
  code?: number;
}

/** Reboot the PS5. Async — the connection drops as soon as Sony's
 *  reboot starts, but the payload sends ACK first; core treats the
 *  expected drop as success. */
/** ok-checked-by-caller: PowerControl reports a declined power action in place. */
export async function powerReboot(addr: string): Promise<PowerControlAck> {
  return invoke<PowerControlAck>("power_reboot", { addr });
}

/** Power off the PS5. Same drop-is-success semantics as reboot.
 *  ok-checked-by-caller: PowerControl reports a declined power action in place. */
export async function powerShutdown(addr: string): Promise<PowerControlAck> {
  return invoke<PowerControlAck>("power_shutdown", { addr });
}

/** What a helper stop ended with (#471): `stopped` (its port went quiet), `not_running`
 *  (nothing answered), or `refused` with the engine's reason — `busy` while a transfer, install
 *  or console file operation runs against that console, `stopping` while another stop or removal
 *  of it runs, `refused` / `still_running` otherwise. */
export type HelperStopResult =
  | { state: "stopped" | "not_running" }
  | { state: "refused"; reason: string; error: string };

/** Turn the console's helper off (`POST /api/ps5/helper/stop`). The engine refuses while it has
 *  a job on that console. Throws only when the engine could not be asked at all. */
export async function helperStop(addr: string): Promise<HelperStopResult> {
  return invoke<HelperStopResult>("ps5_helper_stop", { addr });
}

export type HelperUninstallResult =
  /** `check`: the helper would go ahead; nothing changed. */
  | { state: "ready" }
  | {
      state: "removed";
      /** What happened to Minion's home-screen tile ("removed", "hidden", "failed", ""). */
      tile: string;
      tile_failed: boolean;
      /** Icons the helper had hidden, shown again. */
      icons_shown: number;
      keep_backups: boolean;
      /** The helper stopped answering afterwards (it deletes its folders as it exits). */
      exited: boolean;
    }
  | { state: "refused"; reason: string; error: string; paths: string[] };

/** "Remove PS5Upload from this PS5" (`POST /api/ps5/helper/uninstall`): the helper turns Minion
 *  off and removes its tile, shows the icons it hid, exits and deletes its own folders on the
 *  console (save backups there stay when `keepBackups`). Stored copies of the helper in loaders
 *  are not touched by this call. `check` only asks whether it would go ahead ("ready"). Throws
 *  only when the engine could not be asked at all. */
export async function helperUninstall(
  addr: string,
  keepBackups: boolean,
  check = false,
): Promise<HelperUninstallResult> {
  return invoke<HelperUninstallResult>("ps5_helper_uninstall", { addr, keepBackups, check });
}

/** Wake a console in standby, over Sony's Device Discovery Protocol.
 *
 *  Not Wake-on-LAN — a PS5 does not wake from a magic packet. This speaks the
 *  protocol the PS Remote Play app uses, which needs a `user-credential` the
 *  user captures from that app, and "Enable Remote Play" on the console.
 *
 *  A resolved promise means the datagram was sent. The console never
 *  acknowledges a wake, so callers must not report it as "waking up". */
export async function powerWake(
  host: string,
  credential: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await engineFetch(`${getEngineUrl()}/api/ps5/power/wake`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ host, credential }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error || `wake failed (${res.status})`);
  // The console comes up over the next seconds: have the status poller ask it often meanwhile,
  // so it shows as connected when it is, not at the next 10 s round.
  requestStatusRecheck({ host, wake: true });
  return { ok: !!body.ok };
}

export interface PairForWakeResult {
  /** The wake credential. Store it against the console and wake works. */
  credential: string;
  /** Remote Play session keys returned by the same pairing handshake. */
  regist_key: string;
  rp_key: string;
  nickname: string;
  mac: string;
  account_id_b64: string;
  /** "foreground" | "login-list" — how the console picked the account. */
  account_via: string;
  /** The paired user's name on the console, when the engine could read it (or was told it). */
  user_name?: string;
}

/** Pair with a console so it can be woken later.
 *
 *  No PIN to type: the payload reads the PSN account id off the console and has
 *  Sony's own API mint the pairing PIN, and the engine runs the Remote Play
 *  registration handshake with them (the PIN never comes back here). Only when
 *  Remote Play is off on the PS5 is the user asked (RemotePlayOffError).
 *
 *  The console must be AWAKE with the payload running — which is the opposite
 *  of when waking is useful, so this is a one-time setup step to be offered
 *  while the console is on. */
/** The helper's pairing stopped before changing anything: Remote Play is off on the PS5
 *  (`serviceOff`), or not allowed for the user (`userOff`, FW 10.00 and later). Switching it on is
 *  a setting change, so the app asks first and pairs again with `turnOnRemotePlay`. */
export class RemotePlayOffError extends Error {
  serviceOff: boolean;
  userOff: boolean;
  constructor(message: string, serviceOff: boolean, userOff: boolean) {
    super(message);
    this.name = "RemotePlayOffError";
    this.serviceOff = serviceOff;
    this.userOff = userOff;
  }
}

export async function pairForWake(
  host: string,
  addr?: string,
  /** Pair with the PIN the PS5 shows (Settings › System › Remote Play › Link Device) instead:
   *  the engine registers on its own, no helper needed. `accountIdB64`: the user's PSN account
   *  id, base64 of its 8 bytes. */
  manual?: { pin: string; accountIdB64: string; userName?: string },
  /** The user agreed to switch Remote Play on (helper pairing only). Without it, a PS5 with
   *  Remote Play off is not changed and this throws `RemotePlayOffError`. */
  turnOnRemotePlay = false,
): Promise<PairForWakeResult> {
  const res = await engineFetch(`${getEngineUrl()}/api/ps5/power/pair`, {
    // Asks the helper, then registers with the console: it may take a while.
    timeoutMs: 2 * ENGINE_TIMEOUT_MS,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      manual
        ? { host, addr, pin: manual.pin, account_id: manual.accountIdB64, user_name: manual.userName || undefined }
        : { host, addr, turn_on_remote_play: turnOnRemotePlay || undefined },
    ),
  });
  const body = (await res.json().catch(() => ({}))) as PairForWakeResult & {
    error?: string;
    code?: string;
    service_off?: boolean;
    user_off?: boolean;
  };
  if (res.status === 409 && body.code === "remote_play_off") {
    throw new RemotePlayOffError(body.error || "Remote Play is off on the PS5", !!body.service_off, !!body.user_off);
  }
  if (!res.ok) throw new Error(body.error || `pairing failed (${res.status})`);
  return body;
}

/** How a Wake & sign in call ended (or paused). */
export type WakeLoginResult =
  /** The console signed the user in. */
  | { state: "signed_in" }
  /** An automatic wake (no `askPasscode`) met a login passcode: the console is awake at its
   *  sign-in screen. */
  | { state: "passcode_needed" }
  /** The console waits for the user's passcode; answer with `answerWakePasscode(id, …)`.
   *  `retry`: the last one was wrong. */
  | { state: "passcode"; id: string; retry: boolean; waitS: number };

/** A failed Wake & sign in. `code`: passcode_cancelled, passcode_timeout, passcode_too_many,
 *  passcode_expired, or undefined (the console's own reason is the message). */
export class WakeLoginError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "WakeLoginError";
    this.code = code;
  }
}

async function wakeLoginCall(path: string, payload: unknown): Promise<WakeLoginResult> {
  const res = await engineFetch(`${getEngineUrl()}${path}`, {
    // Answers once the user is signed in, which takes the console as long as it takes.
    timeoutMs: ENGINE_LONG_TIMEOUT_MS,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    signed_in?: boolean;
    passcode_needed?: boolean;
    state?: string;
    id?: string;
    retry?: boolean;
    wait_s?: number;
    error?: string;
    code?: string;
  };
  if (!res.ok)
    throw new WakeLoginError(body.error || `wake + sign-in failed (${res.status})`, body.code);
  if (body.state === "passcode" && body.id)
    return { state: "passcode", id: body.id, retry: !!body.retry, waitS: body.wait_s ?? 180 };
  if (body.passcode_needed) return { state: "passcode_needed" };
  return { state: "signed_in" };
}

/** Wake a console AND sign its user in.
 *
 *  A bare wake lands at the user-select screen; this follows it with a
 *  Remote Play control session so the console comes up on the user's home
 *  screen. Needs the full session keys (regist + rp, both hex) as well as
 *  the wake credential. Long-running — it waits for the console to boot.
 *
 *  `askPasscode`: someone is there to type the user's login passcode, so a console that asks
 *  for one resolves `{state: "passcode"}` (#608). Without it the wake just ends at the sign-in
 *  screen (`passcode_needed`). Rejects with a WakeLoginError otherwise. */
export function wakeAndSignIn(
  host: string,
  credential: string,
  registKey: string,
  rpKey: string,
  opts: { askPasscode?: boolean } = {},
): Promise<WakeLoginResult> {
  return wakeLoginCall("/api/ps5/power/wake-login", {
    host,
    credential,
    regist_key: registKey,
    rp_key: rpKey,
    ask_passcode: !!opts.askPasscode,
  });
}

/** The user's passcode for a held Wake & sign in. Sent to the console, never kept. Resolves
 *  with the next step: signed in, or asked again. */
export function answerWakePasscode(id: string, passcode: string): Promise<WakeLoginResult> {
  return wakeLoginCall("/api/ps5/power/wake-login/passcode", { id, passcode });
}

/** Leave the console at its sign-in screen: always rejects (code passcode_cancelled). */
export function cancelWakePasscode(id: string): Promise<WakeLoginResult> {
  return wakeLoginCall("/api/ps5/power/wake-login/passcode", { id, cancel: true });
}

/** Is the console awake, in standby, or not answering?
 *
 *  Needs neither a credential nor the payload, so it can tell "console is
 *  asleep" apart from "the helper is not running" — which nothing else can. */
export interface DdpStatus {
  code: number;
  status_text: string;
  host_id: string;
  host_name: string;
  host_type: string;
  system_version: string;
  running_app_name: string;
  running_app_titleid: string;
  error?: string;
}

export async function ddpStatus(host: string): Promise<DdpStatus> {
  const res = await engineFetch(
    `${getEngineUrl()}/api/ps5/power/ddp-status?host=${encodeURIComponent(host)}`,
  );
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`ddp status failed (${res.status})`);
  }
  return (await res.json()) as DdpStatus;
}

/** One row in the process manager. `kind` drives the UI's filter + kill
 *  guard: "app" (user game/app), "payload" (user .elf homebrew), or
 *  "system" (Sce* daemons + Sony NPXS apps — hidden by default, killing
 *  them can crash the console). */
export interface ProcessInfo {
  pid: number;
  /** Thread name (ki_tdname). */
  name: string;
  /** Command/executable name (ki_comm), e.g. "eboot.bin". */
  comm: string;
  /** Title id for app/game processes; empty otherwise. */
  title_id: string;
  app_id: number;
  /** Resident set size in MiB. */
  memory_mib: number;
  threads: number;
  kind: "app" | "payload" | "system";
  /** True for the PS5Upload helper's own process — it can't be killed (doing so
   *  would sever the tool's connection), so the UI disables Kill/Restart on it. */
  is_self?: boolean;
}

export interface ProcessListResult {
  processes: ProcessInfo[];
  /** True when the payload truncated the list to fit its buffer. */
  truncated: boolean;
}

export interface ProcessKillAck {
  ok: boolean;
  pid: number;
  err?: string | null;
}

/** Enumerate running processes (detailed). `addr` is the console
 *  address. Read-only. */
export async function processList(addr: string): Promise<ProcessListResult> {
  return invoke<ProcessListResult>("process_list_get", { addr });
}

/** SIGKILL a process by pid. The payload guards self/kernel/init; the
 *  caller must confirm before killing a "system" process. */
/** ok-checked-by-caller: Processes screen distinguishes refused from gone. */
export async function processKill(
  addr: string,
  pid: number,
): Promise<ProcessKillAck> {
  return invoke<ProcessKillAck>("process_kill_pid", { addr, pid });
}

/** Enter rest mode (standby). May be unavailable on some firmware
 *  revisions where the symbol moved — ack carries `err:"standby_unavailable"`
 *  in that case. */
/** ok-checked-by-caller: PowerControl reports a declined power action in place. */
export async function powerStandby(addr: string): Promise<PowerControlAck> {
  return invoke<PowerControlAck>("power_standby", { addr });
}

/** Defer the auto-sleep timer by one tick. Non-destructive; useful
 *  to run on a schedule during long uploads to keep the PS5 awake. */
/** ok-checked-by-caller: PowerControl reports a declined power action in place. */
export async function powerTick(addr: string): Promise<PowerControlAck> {
  return invoke<PowerControlAck>("power_tick", { addr });
}

export interface PowerTelemetry {
  /** Cumulative power-on seconds since first boot. Null when this PS5
   *  generation doesn't expose the metric. */
  operating_seconds: number | null;
  /** Boot/shutdown cycle count. */
  boot_cycles: number | null;
  /** Bit-flagged thermal alert state. 0 = no alert. */
  thermal_alert_flags: number | null;
  /** Power-up cause code (Sony-internal codes — surfaced raw). */
  power_up_cause: number | null;
  /** Why the values above may be empty. Absent from payloads older than
   *  5.1.1, which is why every field here is optional: "we don't know" must
   *  not be rendered as "your firmware doesn't support it".
   *    `ok`                   all four read
   *    `partial`              some read, some failed
   *    `calls_failed`         symbols exist but every call errored
   *    `unsupported_firmware` no sceKernelIccGet* symbol resolves */
  status?: string | null;
  /** How many of the four ICC symbols resolved on this firmware. */
  symbols_resolved?: number | null;
  /** How many values actually arrived. */
  values_ok?: number | null;
}

/** Fetch lifetime ICC telemetry (operating seconds, boot count,
 *  thermal alerts). Read-only — safe even on payloads without
 *  kernel R/W. */
export async function powerTelemetryGet(addr: string): Promise<PowerTelemetry> {
  return invoke<PowerTelemetry>("power_telemetry_get", { addr });
}

// ─── Save data + screenshot listing ───────────────────────────────────

export interface SaveEntry {
  title_id: string;
  user_id: number;
  path: string;
  size: number;
  mtime: number;
  /** "ps5" for native, "ps4" for legacy savedata, "switch" for a save of the Switch emulator
   *  ProsperoEden (never in the console's saves list; see `saveBackupApi.switchSaves`), "ps2" for
   *  a PS2 emulator's cards or saved states, "ps1" for the PS1 emulator PSSwanStation's (see
   *  `saveBackupApi.ps2Saves`). */
  kind: "ps5" | "ps4" | "switch" | "ps2" | "ps1";
}

export interface SaveList {
  saves: SaveEntry[];
}

/** What the helper has open as a decrypted save (`/api/ps5/saves/open`, `/close`). */
export interface OpenSave {
  mounted: boolean;
  /** The save image under /user/home; "" when nothing is open. */
  image: string;
  mount_point: string;
  kind: "ps5" | "ps4" | "";
  was_open?: boolean | null;
  written_back?: boolean | null;
}

async function engineJson<T>(path: string, body: unknown): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}${path}`, {
    // Opening or closing a save copies its image on the console before it answers.
    timeoutMs: ENGINE_LONG_TIMEOUT_MS,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(out.error || `${path} failed (${res.status})`);
  return out;
}

/** Whether a game image on the console keeps its files in LZ4 or zstd packs (null: plain).
 *  Such a game only starts from a ShadowMount+ mount. Reads the image in place. */
export async function imagePacked(addr: string, path: string): Promise<"lz4" | "zstd" | null> {
  const r = await engineJson<{ packed?: string | null }>("/api/ps5/image/packed", { addr: toMgmtAddr(addr), path });
  return r.packed === "lz4" || r.packed === "zstd" ? r.packed : null;
}

/** Mount a save image decrypted on the PS5 (the helper copies it under /data first); an
 *  empty `image` reports what is open. Its files then show under `mount_point` in Files. */
export function savesOpen(addr: string, image: string): Promise<OpenSave> {
  return engineJson<OpenSave>("/api/ps5/saves/open", { addr, image });
}

/** Unmount the open save and write the image back into the real save when it changed. */
export function savesClose(addr: string): Promise<OpenSave> {
  return engineJson<OpenSave>("/api/ps5/saves/close", { addr });
}

/** List save data folders. user_id=0 lists every user's saves. */
export async function savesList(
  addr: string,
  userId?: number,
): Promise<SaveList> {
  return invoke<SaveList>("saves_list", {
    addr,
    userId: userId ?? null,
  });
}

export interface ScreenshotEntry {
  path: string;
  size: number;
  mtime: number;
}

export interface ScreenshotList {
  items: ScreenshotEntry[];
}

/** List screenshots from the PS5 (full-res `/user/av_contents/photo` plus
 *  thumbnails, deduped so each shot appears once). */
export async function screenshotsList(addr: string): Promise<ScreenshotList> {
  return invoke<ScreenshotList>("screenshots_list", { addr });
}

/** List gameplay video clips from the PS5 (`/user/av_contents/video`,
 *  `.webm`/`.mp4`). Same `{path,size,mtime}` shape as screenshots so the
 *  Videos screen reuses the row + generic download path. Video clips
 *  don't need the `.jxr → PNG` conversion screenshots do — they download
 *  as-is and play in any modern player. */
export async function videosList(addr: string): Promise<ScreenshotList> {
  return invoke<ScreenshotList>("videos_list", { addr });
}

/** Convert a downloaded PS5 screenshot (`.jxr` / JPEG XR — HDR, not
 *  viewable in normal apps) into an SDR PNG. Decoding + HDR→SDR
 *  tone-mapping happen in-process in the Rust backend (jxrlib, no external
 *  tool). `srcPath`/`dstPath` are local host paths; `deleteSource` removes
 *  the intermediate `.jxr` after a successful conversion. Returns the PNG
 *  path. Desktop only — errors on mobile. */
export async function convertScreenshot(
  srcPath: string,
  dstPath: string,
  deleteSource: boolean,
  /** `sdr` (tone-mapped 8-bit, the default), `hdr` (16-bit PQ BT.2020 with a cICP chunk) or
   *  `hdr_plain` (the same without the chunk, for viewers that refuse it); #448. */
  mode: ScreenshotPngMode = "sdr",
): Promise<string> {
  return invoke<string>("screenshot_convert", {
    srcPath,
    dstPath,
    deleteSource,
    mode,
  });
}

export type ScreenshotPngMode = "sdr" | "hdr" | "hdr_plain";

// ─── Save data .zip backup / restore ──────────────────────────────────
//
// The Saves screen wraps backups into `<title_id>.zip` (containing
// `<title_id>/<files>` at the zip root). These four commands are thin
// helpers around the local zip envelope — the actual PS5 ↔ host bytes
// still travel through `transfer_download` / `transfer_dir`.

/** Create a scratch directory under the OS temp root. The returned
 *  absolute path is what the caller passes as `destDir` to
 *  `startTransferDownload` (for backup) or as `destDir` to
 *  `saveArchiveBackupFinalize` (for a backup). Always pair with
 *  `saveArchiveCleanupTemp` in a `finally` block. */
export async function saveArchiveMakeTemp(prefix: string): Promise<string> {
  return invoke<string>("save_archive_make_temp", { prefix });
}


/** Best-effort recursive delete of a scratch dir. Refuses to remove
 *  anything outside the system temp root, so a bad call can't wipe
 *  user data. Returns immediately on missing paths. */
export async function saveArchiveCleanupTemp(path: string): Promise<void> {
  await invoke("save_archive_cleanup_temp", { path });
}

/** Zip `<srcDir>/<innerRoot>/` into `destZip`. The resulting archive's
 *  top-level entry is `<innerRoot>/` — i.e. the canonical
 *  `<title_id>.zip` ⇒ `<title_id>/<files>` shape. */
export async function saveArchiveZip(
  srcDir: string,
  innerRoot: string,
  destZip: string,
  // The filename offered as the dialog's defaultPath. On Android `destZip`
  // is a content:// URI with no usable name; pass this so the backend keeps
  // distinct backups from colliding on one fixed Downloads filename.
  fileName?: string,
  // The zip's comment: which PS5 and user the backup came from (`saveBackupApi.note`).
  note?: string,
): Promise<string> {
  // Where the zip landed: `destZip` on desktop, a Downloads file when Android redirected it.
  const written = await invoke<string | null>("save_archive_zip", {
    req: {
      src_dir: srcDir,
      inner_root: innerRoot,
      dest_zip: destZip,
      dest_filename: fileName,
      note,
    },
  });
  return typeof written === "string" && written ? written : destZip;
}

export interface SaveArchiveBackupFinalizeResult {
  kept_files: number;
  stripped_count: number;
  dropped_dirs: number;
}

/** Post-download cleanup before zipping. Strips Sony's `sdimg_` prefix
 *  from PS4-format images (byte 0 = 0x01) so backups look like the
 *  cross-tool resigner convention. Drops any subdirectory of the title
 *  folder other than `sce_sys/` — that's where Sony stores nested
 *  emulator bookkeeping for PS2-Classics, and it shouldn't pollute the
 *  user-facing backup zip. PS5-native images (byte 0 = 0x02) and
 *  `.bin` sealed keys are left alone. */
export async function saveArchiveBackupFinalize(
  srcDir: string,
  titleId: string,
): Promise<SaveArchiveBackupFinalizeResult> {
  return invoke<SaveArchiveBackupFinalizeResult>(
    "save_archive_backup_finalize",
    { req: { src_dir: srcDir, title_id: titleId } },
  );
}

// ─── App lifecycle + rich toast ───────────────────────────────────────

export interface RunningApp {
  app_id: number;
}

export interface AppLifecycleAck {
  ok: boolean;
  action?: string;
  app_id?: number;
  code?: number;
  err?: string;
  apps?: RunningApp[];
}

/** ok-checked-by-caller: Process/app controls report a refusal in place. */
export async function appSuspend(
  addr: string,
  appId: number,
): Promise<AppLifecycleAck> {
  return invoke<AppLifecycleAck>("app_suspend", { addr, appId });
}
/** ok-checked-by-caller: Process/app controls report a refusal in place. */
export async function appResume(
  addr: string,
  appId: number,
): Promise<AppLifecycleAck> {
  return invoke<AppLifecycleAck>("app_resume", { addr, appId });
}
/** ok-checked-by-caller: InstalledApps checks ok to distinguish 'refused' from 'not running'. */
export async function appKill(
  addr: string,
  appId: number,
): Promise<AppLifecycleAck> {
  return invoke<AppLifecycleAck>("app_kill", { addr, appId });
}
export async function appListRunning(addr: string): Promise<AppLifecycleAck> {
  return invoke<AppLifecycleAck>("app_list_running", { addr });
}

export interface ToastPushAck {
  ok: boolean;
  code?: number;
  err?: string;
}

/** Push a styled toast notification to the PS5. Best-effort —
 *  malformed templates are silently dropped by Sony's daemon. */
export async function toastPush(
  addr: string,
  title: string,
  opts?: { subtitle?: string; icon?: string; actionUrl?: string },
): Promise<ToastPushAck> {
  return invoke<ToastPushAck>("toast_push", {
    addr,
    title,
    subtitle: opts?.subtitle ?? null,
    icon: opts?.icon ?? null,
    actionUrl: opts?.actionUrl ?? null,
  });
}

// ─── Diagnostics RPCs ─────────────────────────────────────────────────

/** Drain the kernel log buffer into a string. Empty when nothing
 *  new arrived since the last call. */
export async function klogChunk(
  addr: string,
  maxBytes?: number,
): Promise<string> {
  return invoke<string>("klog_chunk", {
    addr,
    maxBytes: maxBytes ?? null,
  });
}

export interface NetInterface {
  name: string;
  mac: string;
  ipv4: string;
  mtu: number;
  flags: number;
}
export interface NetInterfaceList {
  interfaces: NetInterface[];
  err?: string;
}
export async function netInterfacesGet(
  addr: string,
): Promise<NetInterfaceList> {
  return invoke<NetInterfaceList>("net_interfaces_get", { addr });
}

export interface PeripheralAck {
  ok: boolean;
  action?: string;
  port?: number;
  code?: number;
  err?: string;
}
/** ok-checked-by-caller: PeripheralPanel's run() checks ok once for every action. */
export async function peripheralEject(addr: string): Promise<PeripheralAck> {
  return invoke<PeripheralAck>("peripheral_eject", { addr });
}
/** ok-checked-by-caller: PeripheralPanel's run() checks ok once for every action. */
export async function peripheralBdOff(addr: string): Promise<PeripheralAck> {
  return invoke<PeripheralAck>("peripheral_bd_off", { addr });
}
/** ok-checked-by-caller: PeripheralPanel's run() checks ok once for every action. */
export async function peripheralBdOn(addr: string): Promise<PeripheralAck> {
  return invoke<PeripheralAck>("peripheral_bd_on", { addr });
}
/** Sound the console's beeper once (pattern 0-3).
 *  ok-checked-by-caller: PeripheralPanel's run() checks ok once for every action. */
export async function peripheralBeep(addr: string, pattern = 1): Promise<PeripheralAck> {
  return invoke<PeripheralAck>("peripheral_beep", { addr, pattern });
}
/** Turn the front LED off, or hand it back to the console.
 *  ok-checked-by-caller: PeripheralPanel's run() checks ok once for every action. */
export async function peripheralLedOff(addr: string): Promise<PeripheralAck> {
  return invoke<PeripheralAck>("peripheral_led_off", { addr });
}
/** Front LED brightness (0-2); the console keeps it across restarts.
 *  ok-checked-by-caller: PeripheralPanel's run() checks ok once for every action. */
export async function peripheralLedDim(addr: string, level: number): Promise<PeripheralAck> {
  return invoke<PeripheralAck>("peripheral_led_dim", { addr, level });
}

export interface ModuleInfo {
  handle: number;
  name: string;
  /** Hex string ("0x7f1234…") — preserved as string to avoid JS
   *  Number precision loss past 2^53. */
  base: string;
  code_size: number;
}
export interface ModuleList {
  modules: ModuleInfo[];
  err?: string;
  /** How many the console listed; `refused` of them have no row, and `refused_rc` says why. */
  count?: number;
  refused?: number;
  refused_rc?: string;
}

export interface ProcEntry {
  pid: number;
  name: string;
}
export interface ProcList {
  ok: boolean;
  procs: ProcEntry[];
  truncated?: boolean;
  error?: string;
}
/** Full running-process list (pid + name) — the rich "what's running" used by
 *  the bug-report snapshot. Distinct from {@link procModulesGet}. */
/** ok-checked-by-caller: Processes screen treats ok:false as 'unavailable'. */
export async function procListGet(addr: string): Promise<ProcList> {
  return invoke<ProcList>("proc_list_get", { addr });
}

// ─── Shell + CRC32 + app.db + speed test ──────────────────────────────

export interface ShellRunResult {
  exit_code?: number;
  timed_out: boolean;
  stdout: string;
  cwd?: string;
  session_id?: string;
  err?: string;
}

/** Run a shell command on the PS5. timeoutSecs bounds how long the engine waits for the answer;
 *  the helper cannot stop a built-in that is running. stdout (with stderr merged) capped at 256 KB. */
export async function shellRun(
  addr: string,
  cmd: string,
  sessionId?: string,
  cwd?: string,
  timeoutSecs?: number,
): Promise<ShellRunResult> {
  return invoke<ShellRunResult>("shell_run_cmd", {
    addr,
    cmd,
    sessionId: sessionId ?? null,
    cwd: cwd ?? null,
    timeoutSecs: timeoutSecs ?? null,
  });
}

export interface Crc32Result {
  crc32?: number;
  size?: number;
  err?: string;
}

export async function crc32File(
  addr: string,
  path: string,
): Promise<Crc32Result> {
  return invoke<Crc32Result>("crc32_file_get", { addr, path });
}

export interface AppDbEntry {
  title_id: string;
  app_id: number;
  name: string;
}

export interface AppDbList {
  apps: AppDbEntry[];
  err?: string;
  /** Which reader answered: "sqlite", "sqlite-immutable" or "scan". */
  source?: string;
  /** True when app.db holds rows this list does not (#473). */
  truncated?: boolean;
}

export async function appdbQuery(addr: string): Promise<AppDbList> {
  return invoke<AppDbList>("appdb_query_get", { addr });
}

export interface FsReadPreviewResult {
  size: number;
  /** Base64-encoded file bytes. Use as `data:image/...;base64,<…>`
   *  for images, or decode to UTF-8 for text. Capped at 256 KB. */
  base64: string;
}

export interface FsWriteBytesResult {
  ok: boolean;
  size?: number;
  err?: string;
}

/** Atomic small-file write (≤256 KB). `bytes` is raw bytes — this
 *  helper handles base64 encoding to dodge IPC binary-transfer
 *  awkwardness. For larger files use the regular transfer pipeline. */
/** ok-checked-by-caller: Callers surface a write refusal inline. */
export async function fsWriteBytes(
  addr: string,
  path: string,
  bytes: Uint8Array,
  createOnly = false,
): Promise<FsWriteBytesResult> {
  // Browser-side base64: btoa expects a binary string.
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const bytesB64 = btoa(bin);
  return invoke<FsWriteBytesResult>("fs_write_bytes_run", {
    addr,
    path,
    bytesB64,
    createOnly,
  });
}

/** Convenience: write a UTF-8 string. */
/** ok-checked-by-caller: File editor surfaces a write refusal inline. */
export async function fsWriteText(
  addr: string,
  path: string,
  text: string,
  createOnly = false,
): Promise<FsWriteBytesResult> {
  return fsWriteBytes(addr, path, new TextEncoder().encode(text), createOnly);
}

/** Hand a game off to ShadowMount+ by appending its PS5-side source path
 *  (a game folder or a .ffpkg/.exfat/.ffpfs/.ffpfsc image) to SMP's watched
 *  `manual.lst`. SMP mounts + registers it on the next scan tick — so when SMP
 *  is running, ps5upload uses THIS instead of its own mount/register (which
 *  would race SMP for /user/app + app.db).
 *
 *  Read-modify-write of the small list file; idempotent (skips if the path is
 *  already listed). `added` is false when it was already present. SMP creates
 *  `/data/shadowmount/` itself, so this is only meaningful while SMP runs. */
export function smpManualInstall(
  addr: string,
  path: string,
): Promise<{ added: boolean }> {
  // One edit of a console's list at a time: two hand-offs reading the same list lose one line.
  const key = hostOf(addr);
  const run = (smpListTail.get(key) ?? Promise.resolve()).then(() =>
    appendToManualList(addr, path),
  );
  const tail: Promise<void> = run.then(
    () => {},
    () => {},
  ).finally(() => {
    if (smpListTail.get(key) === tail) smpListTail.delete(key);
  });
  smpListTail.set(key, tail);
  return run;
}

const smpListTail = new Map<string, Promise<void>>();

async function appendToManualList(addr: string, path: string): Promise<{ added: boolean }> {
  // Only a list that is really not there counts as empty (fsWriteText then creates it). A read
  // that fails (a timeout, a busy helper) must fail the hand-off: writing now would replace the
  // whole list with this one line.
  let existing = "";
  if (await fsPathPresent(addr, SMP_MANUAL_LIST_PATH)) {
    const r = await fsReadPreview(addr, SMP_MANUAL_LIST_PATH);
    if (r.base64) {
      const bin = atob(r.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      existing = new TextDecoder().decode(bytes);
    }
  }
  const next = appendManualListLine(existing, path);
  if (next === null) return { added: false };
  const w = await fsWriteText(addr, SMP_MANUAL_LIST_PATH, next);
  if (!w.ok) throw new Error(`Add to ShadowMount+ list: ${w.err ?? "refused"}`);
  return { added: true };
}

export interface Blake3HashResult {
  path: string;
  size: number;
  hash: string;
}

/** BLAKE3 hash a single PS5-side file (~2-3 s per GiB on PS5 UFS).
 *  Crypto-strength integrity check; for casual integrity use CRC32. */
export async function fsBlake3Hash(
  addr: string,
  path: string,
): Promise<Blake3HashResult> {
  return invoke<Blake3HashResult>("fs_blake3_hash", { addr, path });
}

/** Read up to 256 KB of a PS5-side file. Used by the FileSystem
 *  screen's preview pane for small files. */
export async function fsReadPreview(
  addr: string,
  path: string,
  maxBytes?: number,
  /** Start here instead of the beginning: a log's TAIL (the newest lines). */
  offset?: number,
): Promise<FsReadPreviewResult> {
  return invoke<FsReadPreviewResult>("fs_read_preview", {
    addr,
    path,
    maxBytes: maxBytes ?? null,
    offset: offset ?? null,
  });
}

/** Bounds mirror the payload's clamp (payload/include/hw_info.h) and
 *  the engine's range check (engine/crates/ps5upload-core/src/hw.rs).
 *  Keeping them in sync here lets the UI prevent out-of-range
 *  requests before they ever hit the engine round-trip. */
export const FAN_THRESHOLD_MIN_C = 45;
/** Not a temperature: asks the helper to give the fan back to the console. */
export const FAN_RESTORE_CONSOLE = 0;
export const FAN_THRESHOLD_MAX_C = 85;

/** Set the PS5's fan target in °C (`/dev/icc_fan`), or `FAN_RESTORE_CONSOLE`
 *  for the console's own setting. The helper writes it, reads it back, keeps
 *  it across restarts, and puts it back within about 2 s when a game start
 *  resets it — see `payload/src/hw_info.c` (fan guard). */
export async function setFanThreshold(
  transferAddr: string,
  thresholdC: number,
): Promise<void> {
  const addr = toMgmtAddr(transferAddr);
  await invoke("ps5_hw_set_fan_threshold", {
    addr,
    thresholdC: Math.round(thresholdC),
  });
}

/** ShadowMountPlus metadata self-healer. The PS5-side background worker
 *  (payload/src/smp_meta.c) periodically copies missing icon0.png /
 *  pic*.png / param.json from /user/app/<TID>/sce_sys into
 *  /user/appmeta/<TID> to fix SMP's blank-tile failure mode. Off by
 *  default; the desktop opts in via `smpMetaControl({action:"start"})`,
 *  then polls `smpMetaStats` to render progress. */
export interface SmpMetaStats {
  running: boolean;
  poll_seconds: number;
  /** Unix seconds, 0 if no sweep has completed yet. */
  last_run_unix: number;
  games_scanned: number;
  icons_healed: number;
  pics_healed: number;
  json_healed: number;
  still_missing: number;
  /** Empty string when no game is unfixable. */
  last_missing: string;
}

export interface SmpMetaControlAck {
  ok: boolean;
  /** Post-clamp [5, 600] interval. Always populated. */
  poll_seconds: number;
  /** Sentinel; empty on success. Only known value:
   *  "pthread_create_failed". */
  err: string;
}

export type SmpMetaAction = "start" | "run_now" | "set_poll";

/** ok-checked-by-caller: ShadowMount panel reports refusal in place. */
export async function smpMetaControl(
  transferAddr: string,
  action: SmpMetaAction,
  interval?: number,
): Promise<SmpMetaControlAck> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpMetaControlAck>("ps5_smp_meta_control", {
    addr,
    action,
    interval: interval ?? null,
  });
}

export async function smpMetaStats(
  transferAddr: string,
): Promise<SmpMetaStats> {
  const addr = toMgmtAddr(transferAddr);
  return invoke<SmpMetaStats>("ps5_smp_meta_stats", { addr });
}

export type LibraryKind = "game" | "image";

export interface LibraryEntry {
  kind: LibraryKind;
  /** Display name (folder name for games, filename for disk images). */
  name: string;
  /** Absolute PS5 path. */
  path: string;
  /** Volume this entry lives on (e.g. "/data", "/mnt/ext1"). */
  volume: string;
  /** Scan suffix this entry was found under (e.g. "homebrew"). */
  scope: string;
  /** Size in bytes. For folders, the size the PS5 reported for the
   *  directory entry itself (usually 0 — not the recursive total). */
  size: number;
  /** For `image` kind only: the disk image type derived from the file
   *  extension. `exfat` = .exfat (exFAT volume), `ffpkg` = .ffpkg
   *  (UFS2 volume), `ffpfs` = .ffpfs (PFS save-data volume,
   *  experimental), `ffpfsc` = compressed container (SMP playback, decompress to edit).
   *  Null for game entries. Drives the label + mount
   *  behavior in the Library row. */
  imageFormat?: "exfat" | "ffpkg" | "ffpfs" | "ffpfsc" | null;
  /** For `game` kind: PS5 title id (e.g. "PPSA00000") read from the
   *  game's sce_sys/param.json during scan. Used to dedup rows when
   *  the same game appears at multiple paths -- typically when a
   *  disk image is mounted AND its backing folder is also accessible
   *  on the filesystem. */
  titleId?: string | null;
  /** Last-modified time in seconds since the Unix epoch (st_mtime
   *  from the payload's lstat). 0 means the payload's stat failed
   *  for this entry, OR the running payload predates the field —
   *  treat as "unknown" and sort it to the end of date-sorted
   *  views. Used by the "Most recent first" / "Oldest first" sort
   *  options in the Library. */
  mtime?: number;
  /** For `game` kind: the game's name from its param.json, read during the scan; null when
   *  it has none. */
  title?: string | null;
}

/** Walk every non-placeholder PS5 volume recursively and return all games
 *  and disk images found anywhere on them.
 *
 *  Detection rules:
 *   - **Game folder** = a directory whose `sce_sys/param.json` exists
 *     and is a regular file. Matches Sony's own convention; robust
 *     against extracted fragments since fragments don't carry
 *     `sce_sys/param.json`.
 *   - **Disk image** = a file whose name (case-insensitive) ends in
 *     `.exfat`, `.ffpkg`, `.ffpfs` or `.ffpfsc`.
 *
 *  Determinism guarantees:
 *   - Listings are sorted by (kind, name) before they drive traversal
 *     or output, so the PS5 returning entries in inode order vs
 *     alphabetical doesn't change what we find or how we walk.
 *   - Entries are deduplicated by absolute path via a Map, so the
 *     same game can't be counted twice even if a symlink loop or
 *     bind-mount re-exposes it on a different route.
 *   - `visited` set short-circuits cycles: any path we've already
 *     descended into doesn't get re-walked.
 *   - Entry cap is deliberately high (200 k per volume) — earlier
 *     values (50 k) cut off on populated drives and produced
 *     different counts across refreshes depending on walk order.
 *
 *  Skipped subtrees (don't contain user-visible library content):
 *   - `/data/ps5upload/` — our own transfer journal / spool / tx-log
 *   - dot-prefixed directories (`.git/`, `.cache/`, …) — hidden tool state
 *   - `sce_sys/`, `sce_module/`, `prx/` at any depth — these are game
 *     internals; if we're seeing them at the top of a walk the user
 *     has messy data, but recursing in won't yield games anyway
 *
 *  Permission-denied / non-existent paths are silently skipped — the
 *  PS5 has plenty of system-only directories a user payload can't
 *  read, and they're not library content. Any other failure (a timeout,
 *  a busy helper) is tried once more; pages already read are kept, and
 *  the result says `incomplete` so the screen can tell the user. */
export async function scanLibraryChecked(
  transferAddr: string,
): Promise<{ entries: LibraryEntry[]; incomplete: boolean }> {
  const addr = toMgmtAddr(transferAddr);
  let incomplete = false;
  const volumesRaw = await invoke<{ volumes?: Volume[] }>("ps5_volumes", {
    addr,
  });
  // Walk every non-placeholder volume — the walker only ever reads
  // (list_dir, stat for sce_sys/param.json), so a read-only mount is
  // perfectly walkable. Pre-2.2.52 we filtered by `writable` too, which
  // hid games inside a UFS-DD .ffpkg whenever the PS5 kernel forced
  // MNT_RDONLY on the mount (Sony's UFS_DOWNLOAD_DATA image_type tends
  // to come back read-only on some firmwares regardless of the LVD-RW
  // flag we passed). The Move-modal still applies its own writable
  // filter; this list is just the scan roots.
  const volumes = (volumesRaw?.volumes ?? []).filter((v) => !v.is_placeholder);
  // Set of volume roots — used by the walker to skip descending into
  // a path that's also a top-level volume root. Without this, a /data
  // walk and a /data/homebrew/PPSA17599 walk race for the shared
  // visited set and one short-circuits the other; whichever wins
  // determines whether the game inside surfaces. With it, the
  // dedicated mount walk always runs from a clean seed.
  const volumePathSet = new Set(volumes.map((v) => v.path));

  const MAX_DEPTH = 8;
  // Deliberately high — lower caps (50 k) used to bail out mid-walk on
  // populated drives, producing different game counts on each refresh
  // depending on which branch of the DFS got visited first.
  const MAX_ENTRIES_PER_VOLUME = 200_000;
  const SKIP_BASENAMES = new Set([
    "sce_sys",
    "sce_module",
    "prx",
    "system",
    "system_data",
    "system_ex",
    "preinst",
    "update",
  ]);
  const SKIP_ABS_PATHS = new Set(["/data/ps5upload"]);

  // Dedupe by absolute path. A Map (rather than pushing into an
  // array) keeps the last observation and silently drops re-finds,
  // so symlink loops or multiple volumes exposing the same mount
  // converge on a single row.
  const byPath = new Map<string, LibraryEntry>();
  // Track visited directories so walker cycles terminate. Keyed by
  // absolute path; values don't matter.
  const visited = new Set<string>();
  // Per-directory mtime captured from the parent's listing. We
  // emit game entries when we discover sce_sys/param.json *inside*
  // a directory, but the mtime we want is the *directory's* —
  // which we already saw in the parent's listing. This map
  // bridges the gap so the "Most recent first" sort works for
  // game folders too.
  const dirMtime = new Map<string, number>();

  const scanLimit = createScanLimiter(6);

  const listDir = async (
    path: string,
  ): Promise<
    Array<{ name?: string; kind?: string; size?: number; mtime?: number }>
  > =>
    scanLimit(async () => {
      type Entry = { name?: string; kind?: string; size?: number; mtime?: number };
      const out: Entry[] = [];
      let retried = false;
      // The helper paginates directory listings. A busy games directory can
      // put every image beyond the first page; honor the same scan budget.
      while (out.length < MAX_ENTRIES_PER_VOLUME) {
        try {
          const res = await invoke<{ entries?: Entry[]; truncated?: boolean }>(
            "ps5_list_dir", { addr, path, offset: out.length, limit: 512 },
          );
          const page = res.entries ?? [];
          out.push(...page);
          if (!res.truncated || page.length === 0) break;
        } catch (e) {
          if (isListingRefused(e)) break;
          if (!retried) {
            retried = true;
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }
          incomplete = true;
          break;
        }
      }
      // Stable sort: dir/file kind first, then name. Eliminates
      // non-determinism from the payload returning entries in
      // inode or readdir order instead of alphabetical.
      out.sort((a, b) => {
        const ak = a.kind ?? "";
        const bk = b.kind ?? "";
        if (ak !== bk) return ak.localeCompare(bk);
        return (a.name ?? "").localeCompare(b.name ?? "");
      });
      return out;
    });

  const walkVolume = async (volumePath: string): Promise<void> => {
    let scanned = 0;
    const stack: Array<{ path: string; depth: number }> = [
      { path: volumePath, depth: 0 },
    ];
    while (stack.length > 0) {
      if (scanned >= MAX_ENTRIES_PER_VOLUME) break;
      const frame = stack.pop();
      if (!frame) break;
      const { path, depth } = frame;
      if (depth > MAX_DEPTH) continue;
      if (SKIP_ABS_PATHS.has(path)) continue;
      if (visited.has(path)) continue;
      visited.add(path);

      const listing = await listDir(path);
      scanned += listing.length;

      const dirNames: string[] = [];
      for (const e of listing) {
        if (!e.name) continue;
        if (e.kind === "file") {
          const lower = e.name.toLowerCase();
          const imageFormat: LibraryEntry["imageFormat"] =
            lower.endsWith(".exfat")
              ? "exfat"
              : lower.endsWith(".ffpkg")
                ? "ffpkg"
                : lower.endsWith(".ffpfs")
                  ? "ffpfs"
                  : lower.endsWith(".ffpfsc")
                    ? "ffpfsc"
                    : null;
          if (imageFormat) {
            const full = path === "/" ? `/${e.name}` : `${path}/${e.name}`;
            byPath.set(full, {
              kind: "image",
              name: e.name,
              path: full,
              volume: volumePath,
              scope: path,
              size: typeof e.size === "number" ? e.size : 0,
              imageFormat,
              mtime: typeof e.mtime === "number" ? e.mtime : 0,
            });
          }
        } else if (e.kind === "dir") {
          dirNames.push(e.name);
          // Capture the directory's mtime now while we have the
          // parent listing in hand; emitted later when we discover
          // a game inside this directory (the game's "added"
          // timestamp is the folder's mtime, not the param.json's).
          if (typeof e.mtime === "number" && e.mtime > 0) {
            const childAbs = path === "/" ? `/${e.name}` : `${path}/${e.name}`;
            dirMtime.set(childAbs, e.mtime);
          }
        }
      }

      const hasSceSys = dirNames.includes("sce_sys");
      if (hasSceSys) {
        const sceSysPath = path === "/" ? "/sce_sys" : `${path}/sce_sys`;
        const sceContents = await listDir(sceSysPath);
        const hasParamJson = sceContents.some(
          (c) => c.name === "param.json" && c.kind === "file",
        );
        if (hasParamJson) {
          const basename =
            path === volumePath
              ? volumePath.split("/").pop() || volumePath
              : path.split("/").pop() || path;
          byPath.set(path, {
            kind: "game",
            name: basename,
            path,
            volume: volumePath,
            scope: path.substring(0, path.lastIndexOf("/")) || "/",
            size: 0,
            mtime: dirMtime.get(path) ?? 0,
          });
          continue;
        }
      }

      // Push children in reverse sorted order so stack.pop() yields
      // them in ascending alphabetical order — makes the walk order
      // predictable and the entry-cap cutoff deterministic.
      for (let i = dirNames.length - 1; i >= 0; i--) {
        const name = dirNames[i];
        if (name.startsWith(".")) continue;
        if (SKIP_BASENAMES.has(name)) continue;
        const child = path === "/" ? `/${name}` : `${path}/${name}`;
        if (SKIP_ABS_PATHS.has(child)) continue;
        if (visited.has(child)) continue;
        // Skip descending into another volume's root — it gets its
        // own dedicated walkVolume call. Without this, a /data walk
        // descending into /data/homebrew/PPSA17599 (where a .ffpkg
        // is mounted) would mark that path visited and short-circuit
        // the dedicated mount walk; the games inside would only
        // surface if the /data walk reached them under the entry cap.
        // The volumePathSet is captured at scanLibrary entry so the
        // skip stays consistent across concurrent walks.
        if (child !== volumePath && volumePathSet.has(child)) continue;
        stack.push({ path: child, depth: depth + 1 });
      }
    }
  };

  await Promise.all(volumes.map((v) => walkVolume(v.path)));

  // Dedup-by-title-id pass: a game folder may surface at multiple
  // paths when an .exfat image is mounted (e.g., the game appears
  // BOTH at its original /data/homebrew/<id> folder AND at the
  // /mnt/ps5upload/<mountname>/ nullfs view). Without dedup, the
  // Library shows two rows with identical Install buttons -- if the
  // user installs from the wrong one, the registration state is
  // confusing. Fetch title_id for each game and keep one path per
  // title_id, preferring the /mnt/ps5upload/* variant since that's
  // the PS5-native mount form that Sony's launcher expects for
  // nullfs-backed titles.
  const rawGames = Array.from(byPath.values()).filter((e) => e.kind === "game");
  const rawNonGames = Array.from(byPath.values()).filter(
    (e) => e.kind !== "game",
  );
  // Fetch title_ids concurrently, capped by the same 6-slot limiter
  // the walker uses. 20ish games ~= ~200ms total on LAN.
  const titleIdLimit = createScanLimiter(6);
  const withTitleIds = await Promise.all(
    rawGames.map(async (game) => {
      const meta = await titleIdLimit(() => fetchGameMeta(addr, game.path));
      return {
        ...game,
        titleId: meta.title_id ?? null,
        title: meta.title ?? null,
      };
    }),
  );
  // Group by titleId, pick the preferred path per group.
  const byTitleId = new Map<string, LibraryEntry[]>();
  const noTitleId: LibraryEntry[] = [];
  for (const g of withTitleIds) {
    if (!g.titleId) {
      noTitleId.push(g);
      continue;
    }
    const list = byTitleId.get(g.titleId) ?? [];
    list.push(g);
    byTitleId.set(g.titleId, list);
  }
  const dedupedGames: LibraryEntry[] = [...noTitleId];
  for (const [, candidates] of byTitleId) {
    if (candidates.length === 1) {
      dedupedGames.push(candidates[0]);
      continue;
    }
    // Prefer a mount-backed path; fall back to alphabetical first.
    const mountBacked = candidates.find((c) =>
      c.path.startsWith("/mnt/ps5upload/"),
    );
    dedupedGames.push(
      mountBacked ?? candidates.sort((a, b) => a.path.localeCompare(b.path))[0],
    );
  }
  const entries = [...dedupedGames, ...rawNonGames];
  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      const order: Record<LibraryKind, number> = { game: 0, image: 1 };
      return order[a.kind] - order[b.kind];
    }
    if (a.volume !== b.volume) return a.volume.localeCompare(b.volume);
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    return a.name.localeCompare(b.name);
  });
  // No drive listed at all (mid-mount, say) is not a console with nothing on it.
  return { entries, incomplete: incomplete || volumes.length === 0 };
}

/** {@link scanLibraryChecked} for a caller that has nowhere to say a scan came back short. */
export async function scanLibrary(transferAddr: string): Promise<LibraryEntry[]> {
  return (await scanLibraryChecked(transferAddr)).entries;
}

/** A folder the helper may not read or that is not there: not library content, not a failure.
 *  EPERM, EACCES, or the helper's allowlist. */
function isListingRefused(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return isPathMissingError(e) || /_errno_(?:1|13)(?!\d)|not_allowed|denied/.test(msg);
}

/** Tiny async gate: cap in-flight work to `max`, queue the rest FIFO.
 *  Inlined here (rather than importing from lib/limitConcurrency) so
 *  scanLibrary's limiter has its own counter independent of the
 *  per-row meta-fetch limiter — otherwise a big scan would starve the
 *  lazy fetches that happen after render. */
function createScanLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= max) return;
    const resume = queue.shift();
    if (!resume) return;
    active += 1;
    resume();
  };
  return async function limited<T>(fn: () => Promise<T>): Promise<T> {
    await new Promise<void>((resolve) => {
      queue.push(resolve);
      next();
    });
    try {
      return await fn();
    } finally {
      active -= 1;
      next();
    }
  };
}

/** PS5 game metadata shape — matches the engine's `GameMetaResponse`.
 *  All fields are optional so a folder without param.json still returns
 *  a well-formed object the UI can merge against. */
export interface GameMeta {
  title: string | null;
  title_id: string | null;
  content_id: string | null;
  content_version: string | null;
  application_category_type: number | null;
  has_icon: boolean;
}

/** Configured engine base URL — usually the local sidecar, but may be a
 *  remote/self-hosted engine. Read per-call so a Settings change takes
 *  effect without a reload (used for `<img src>` icon URLs + game-meta). */
const engineBase = getEngineUrl;

/** Fetch title + cover info for a game folder on the PS5. Backing is the
 *  engine's `/api/ps5/game-meta` endpoint which in turn uses FS_READ to
 *  pull `sce_sys/param.json` off the console. Returns a GameMeta with
 *  all fields null + has_icon=false on any failure (path denied, no
 *  param.json, PS5 unreachable) — the UI falls back to the folder name.
 */
export async function fetchGameMeta(
  transferAddr: string,
  path: string,
): Promise<GameMeta> {
  const mgmt = toMgmtAddr(transferAddr);
  const url = `${engineBase()}/api/ps5/game-meta?addr=${encodeURIComponent(
    mgmt,
  )}&path=${encodeURIComponent(path)}`;
  const empty: GameMeta = {
    title: null,
    title_id: null,
    content_id: null,
    content_version: null,
    application_category_type: null,
    has_icon: false,
  };
  // 10s is generous for a meta lookup — the engine reads `param.json`
  // (small, hundreds of bytes) and returns. Without the cap, a hung
  // PS5 mid-FS_READ would leave Library's per-row meta-fetch promises
  // pending forever; the row spinner spins until navigation.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return empty;
    const body = (await res.json()) as Partial<GameMeta>;
    return { ...empty, ...body };
  } catch {
    return empty;
  } finally {
    clearTimeout(timer);
  }
}

/** Stable URL pointing at the engine's game-icon endpoint for this folder.
 *  Suitable for `<img src=...>` — the engine streams back `image/png`
 *  (or 404 if no icon). Browser caches the response for 5 minutes. */
export function gameIconUrl(transferAddr: string, path: string, size?: IconSize): string {
  const mgmt = toMgmtAddr(transferAddr);
  return `${engineBase()}/api/ps5/game-icon?addr=${encodeURIComponent(
    mgmt,
  )}&path=${encodeURIComponent(path)}${sizeQuery(size)}`;
}

/** A scaled cover the engine makes once and caches (128, 256 or 384 px). A console's
 *  icon0.png is 300-700 KiB at 512 px; a grid of hundreds of them stuttered on macOS (#450).
 *  Absent: the full cover. */
export type IconSize = 128 | 256 | 384;

/** The size grids ask for: sharp at a card's width on a 2x display. */
export const GRID_ICON_SIZE: IconSize = 384;

/** The scaled cover for an icon drawn `cssPx` wide, sharp on a 2x display. */
export function iconSizeFor(cssPx: number): IconSize {
  const device = cssPx * 2;
  return device <= 128 ? 128 : device <= 256 ? 256 : 384;
}

function sizeQuery(size: IconSize | undefined): string {
  return size ? `&size=${size}` : "";
}

/** How an installed title got onto the PS5:
 *   - "registered" — mounted/registered by ps5upload from a game folder,
 *                    `.exfat`/`.ffpkg` image, or upload (we track these via
 *                    /user/app/<id>/mount.lnk; `source` + `imageBacked` set).
 *   - "pkg"        — installed from a `.pkg` via Sony's installer (or shipped
 *                    with the console). `system: true` marks NPXS titles
 *                    (Store, Settings, …) that are dangerous to uninstall. */
export type InstalledAppOrigin = "registered" | "pkg";

export interface InstalledTitle {
  titleId: string;
  titleName: string;
  origin: InstalledAppOrigin;
  /** registered + disk-image-backed (.exfat/.ffpkg) vs plain folder. */
  imageBacked: boolean;
  /** registered: the source path we registered from (empty otherwise). */
  source: string;
  /** NPXS-prefixed system title — UI greys it and double-confirms uninstall. */
  system: boolean;
  /** The title ID the game keeps its saves under when another edition's (param.json
   *  `savedata.titleIdForSharing`, #1119); absent when it is the game's own. */
  saveTitleId?: string;
  /** It says it is an app, not a game (#1233). */
  app?: boolean;
  /** When it was put on the PS5 (Unix seconds); absent when the PS5 did not say. */
  installedAt?: number;
}

export interface InstalledAppsResult {
  titles: InstalledTitle[];
  /** True if the payload couldn't report the "registered" set (older
   *  payload); the UI then shows everything as "installed" with a note. */
  registeredUnavailable: boolean;
  /** True if the console's list may be missing titles (a listing hit its
   *  page size, or app.db could not be read in full, #473). */
  incomplete: boolean;
}

/** List every installed title on the PS5, grouped by origin. Routes through
 *  the engine's `/api/ps5/apps/installed` (filesystem enumeration of
 *  /user/appmeta — no sqlite, safe on FW 9.60). */
export async function appsInstalled(
  transferAddr: string,
): Promise<InstalledAppsResult> {
  const addr = toMgmtAddr(transferAddr);
  const res = await invoke<{
    titles?: Array<{
      title_id?: string;
      title_name?: string;
      origin?: string;
      image_backed?: boolean;
      source?: string;
      system?: boolean;
      save_title_id?: string;
      app?: boolean;
      installed_at?: number;
    }>;
    registered_unavailable?: boolean;
    incomplete?: boolean;
  }>("ps5_apps_installed", { addr });
  const titles: InstalledTitle[] = (res?.titles ?? [])
    .filter((t): t is { title_id: string } & typeof t => !!t.title_id)
    .map((t) => ({
      titleId: t.title_id,
      titleName:
        t.title_name && t.title_name.trim() ? t.title_name : t.title_id,
      origin: t.origin === "registered" ? "registered" : "pkg",
      imageBacked: !!t.image_backed,
      source: t.source ?? "",
      system: !!t.system,
      ...(t.save_title_id ? { saveTitleId: t.save_title_id.toUpperCase() } : {}),
      ...(t.app ? { app: true } : {}),
      ...(t.installed_at ? { installedAt: t.installed_at } : {}),
    }));
  return {
    titles,
    registeredUnavailable: !!res?.registered_unavailable,
    incomplete: !!res?.incomplete,
  };
}

export type InstalledPkgKind = "base" | "patch" | "dlc";

export interface InstalledPkgArtifact {
  kind: InstalledPkgKind;
  path: string;
  size: number;
  fingerprint: string;
  contentId: string;
  /** The package header's own name (an add-on's name); empty when it could not be read. */
  title?: string;
}

/** Read the actual installed package files for one title — app.pkg,
 * patch.pkg, and add-on packages — with sampled identities. This is stronger
 * than `appsInstalled`, whose title-level row cannot tell a base from a patch
 * or a specific DLC. */
export async function pkgInstalledInventory(
  transferAddr: string,
  titleId: string,
): Promise<InstalledPkgArtifact[]> {
  const addr = toMgmtAddr(transferAddr);
  const res = await invoke<{
    artifacts?: Array<{
      kind?: string;
      path?: string;
      size?: number;
      fingerprint?: string;
      content_id?: string;
      title?: string;
    }>;
  }>("pkg_installed_inventory", { addr, titleId });
  return (res?.artifacts ?? [])
    .filter(
      (a): a is typeof a & { kind: InstalledPkgKind; path: string } =>
        (a.kind === "base" || a.kind === "patch" || a.kind === "dlc") &&
        typeof a.path === "string" &&
        a.path.length > 0,
    )
    .map((a) => ({
      kind: a.kind,
      path: a.path,
      size: a.size ?? 0,
      fingerprint: a.fingerprint ?? "",
      contentId: a.content_id ?? "",
      title: a.title ?? "",
    }));
}

/** What the console already has for the package about to be installed.
 *
 * Answered by the ENGINE, deliberately: it applies the same artifact matching
 * its own completion check uses, so the badge and the install result can't
 * disagree. That matters most for a PS5 debug package, whose console artifact is
 * the package's INNER image — its size and hash can never equal the outer
 * container's, so a client-side fingerprint comparison reads "not installed"
 * for a title the console has. `unknown` means the console couldn't be read and
 * must never be treated as "not installed". */
export interface PkgInstallPreflight {
  state:
    | "installed"
    | "different_version_installed"
    | "base_missing"
    | "not_installed"
    | "unknown";
  titleId: string;
  detail: string;
  category: string;
  installedVersion: string | null;
  installedArtifacts: InstalledPkgArtifact[];
}

export async function pkgInstallPreflight(
  transferAddr: string,
  contentId: string,
  opts?: {
    packageType?: string | null;
    size?: number;
    fingerprint?: string;
  },
): Promise<PkgInstallPreflight | null> {
  try {
    const res = await invoke<{
      state?: string;
      title_id?: string;
      detail?: string;
      category?: string;
      installed_version?: string | null;
      installed_artifacts?: Array<{
        kind?: string;
        path?: string;
        size?: number;
        fingerprint?: string;
        content_id?: string;
      }>;
    }>("pkg_install_preflight", {
      addr: toMgmtAddr(transferAddr),
      contentId,
      packageType: opts?.packageType ?? null,
      expectedSize: opts?.size ?? null,
      packageFingerprint: opts?.fingerprint ?? null,
    });
    if (typeof res?.state !== "string") return null;
    return {
      state: res.state as PkgInstallPreflight["state"],
      titleId: res.title_id ?? "",
      detail: res.detail ?? "",
      category: res.category ?? "",
      installedVersion: res.installed_version ?? null,
      installedArtifacts: (res.installed_artifacts ?? [])
        .filter(
          (a) =>
            (a.kind === "base" || a.kind === "patch" || a.kind === "dlc") &&
            typeof a.path === "string" &&
            a.path.length > 0,
        )
        .map((a) => ({
          kind: a.kind as InstalledPkgArtifact["kind"],
          path: a.path as string,
          size: a.size ?? 0,
          fingerprint: a.fingerprint ?? "",
          contentId: a.content_id ?? "",
        })),
    };
  } catch {
    // A failed preflight is "unknown", never "not installed" — the caller must
    // not block or mislabel an install because a probe failed.
    return null;
  }
}

/** Whether the console is settled enough to take a .pkg install — the engine
 *  round-trips the AppListRegistered frame, which goes unanswered while the
 *  console is recovering from a prior install (the post-install SceShellUI
 *  black-screen blip). Returns false on any error (treat "can't tell" as
 *  "not ready" so the caller waits rather than firing into the blip). */
export async function consoleReadiness(host: string): Promise<boolean> {
  try {
    const res = await invoke<{ ready?: boolean }>("ps5_readiness", {
      addr: toMgmtAddr(host),
    });
    return !!res?.ready;
  } catch {
    return false;
  }
}

/** One `.pkg` found on a connected external/USB drive. */
export interface ExternalPkg {
  /** Absolute on-console path, e.g. `/mnt/usb0/games/foo.pkg`. */
  path: string;
  /** The drive mount it was found under (`/mnt/usb0`, `/mnt/ext1`). */
  drive: string;
  /** Basename. */
  name: string;
  size: number;
  /** ContentID (empty only when the fast scan cannot reach/parse the header). */
  contentId: string;
  /** Title id (CUSA…/PPSA…) derived from the content id. */
  titleId: string;
  /** "ps4" | "ps5" | "" — from header magic + title-id prefix. */
  platform: string;
}

/** List `.pkg` files on connected external/USB drives. These install in place
 *  (the engine copies the file to /user/data first — Sony's installer can't
 *  read the exfat USB mount directly — then runs the normal install cascade),
 *  so they need no upload from the desktop. */
export async function pkgScanExternal(
  transferAddr: string,
  /** A game's title id: only its packages, and the scan skips hidden and game folders (a game
   *  page). Absent: every package in every folder (Upload & Install). */
  forTitle?: string,
): Promise<ExternalPkg[]> {
  const addr = toMgmtAddr(transferAddr);
  const res = await invoke<{
    packages?: Array<{
      path?: string;
      drive?: string;
      name?: string;
      size?: number;
      content_id?: string;
      title_id?: string;
      platform?: string;
    }>;
  }>("pkg_scan_external", forTitle ? { addr, forTitle } : { addr });
  return (res?.packages ?? [])
    .filter((p): p is { path: string } & typeof p => !!p.path)
    .map((p) => ({
      path: p.path,
      drive: p.drive ?? "",
      name: p.name ?? p.path.split("/").pop() ?? p.path,
      size: p.size ?? 0,
      contentId: p.content_id ?? "",
      titleId: p.title_id ?? "",
      platform: p.platform ?? "",
    }));
}

/** Authoritative metadata for one on-console package. Reads PARAM.SFO from a
 *  CNT package or the embedded CNT/param.json metadata in a PS5 FIH package.
 *  Fields remain best-effort when metadata entries are absent or encrypted. */
export interface PkgConsoleMetadata {
  contentId: string;
  title: string;
  titleId: string;
  /** PARAM.SFO CATEGORY: "gd" (base) / "gp" (update) / "ac" (DLC) / …. */
  category: string;
  /** PARAM.SFO APP_VER, e.g. "01.04". */
  appVer: string;
  platform: string;
  authenticity?: "fake_debug" | "retail" | "unknown";
  /** Full sampled package identity when the caller supplied the file size. */
  fingerprint: string;
}

/** Parse one on-console pkg (e.g. on `/mnt/usb0`) for its title, version
 *  (APP_VER), category, and content id — via a few ranged reads on the engine.
 *  Lazily enriches the External Packages rows the fast scan leaves sparse.
 *  Returns null on error so callers can simply skip enrichment for that row. */
export async function pkgMetadataConsole(
  transferAddr: string,
  path: string,
  size?: number,
): Promise<PkgConsoleMetadata | null> {
  const addr = toMgmtAddr(transferAddr);
  try {
    const m = await invoke<{
      content_id?: string;
      title?: string;
      title_id?: string;
      category?: string;
      app_ver?: string;
      platform?: string;
      authenticity?: "fake_debug" | "retail" | "unknown";
      fingerprint?: string;
    }>("pkg_metadata_console", { addr, path, size: size ?? null });
    return {
      contentId: m?.content_id ?? "",
      title: m?.title ?? "",
      titleId: m?.title_id ?? "",
      category: m?.category ?? "",
      appVer: m?.app_ver ?? "",
      platform: m?.platform ?? "",
      authenticity: m?.authenticity ?? "unknown",
      fingerprint: m?.fingerprint ?? "",
    };
  } catch {
    return null;
  }
}

/** `crossOrigin` for an `<img>` of one of the engine's images (icons, covers), else undefined.
 *  The Linux app's webview sends no Referer from its tauri:// page to the engine, so a plain
 *  image request carries nothing the engine can trust and is refused as cross-site; a CORS
 *  request carries the app's Origin, which the engine accepts. */
export function engineImageCors(src: string | null | undefined): "anonymous" | undefined {
  return src && src.startsWith(`${engineBase()}/`) ? "anonymous" : undefined;
}

/** Stable `<img src=...>` URL for an installed title's cover art
 *  (/user/appmeta/<titleId>/icon0.png), streamed back as `image/png` by
 *  the engine. Works identically on desktop and Android (in-process engine
 *  on the same loopback port; CSP allows 127.0.0.1:19113 for img-src). */
export function appIconUrl(transferAddr: string, titleId: string, size?: IconSize): string {
  const mgmt = toMgmtAddr(transferAddr);
  return `${engineBase()}/api/ps5/app-icon?addr=${encodeURIComponent(
    mgmt,
  )}&title_id=${encodeURIComponent(titleId)}${sizeQuery(size)}`;
}

/**
 * Cache keys for cover art. Exported as functions rather than inlined at
 * each use so the synchronous lookups below and the async fetches above
 * cannot drift apart — a mismatch would not fail loudly, it would just
 * mean every read missed and the cache silently did nothing.
 *
 * Keyed on the console as well as the title: one console's artwork must
 * never be served under another's name.
 */
const appIconKey = (addr: string, titleId: string, size?: IconSize) =>
  `app|${addr}|${titleId}${size ? `|${size}` : ""}`;
const gameIconKey = (addr: string, path: string, size?: IconSize) =>
  `game|${addr}|${path}${size ? `|${size}` : ""}`;

/**
 * Artwork this session already holds for a title, or undefined.
 *
 * Synchronous by design: a caller reads it during render and hands it to
 * `useImageRetry` as `cached`, so a re-mounted screen paints its covers on
 * the first frame rather than re-deriving bytes it is already holding.
 */
export function cachedAppIcon(
  transferAddr: string,
  titleId: string,
  size?: IconSize,
): string | undefined {
  return getCachedIcon(appIconKey(toMgmtAddr(transferAddr), titleId, size));
}

/** Folder cover art this session already holds. See {@link cachedAppIcon}. */
export function cachedGameIcon(
  transferAddr: string,
  path: string,
  size?: IconSize,
): string | undefined {
  return getCachedIcon(gameIconKey(toMgmtAddr(transferAddr), path, size));
}

/**
 * Cover art as a `data:` URL, fetched through the Tauri IPC instead of by
 * pointing an `<img>` at the engine.
 *
 * Only used as a fallback (see `useImageRetry`). A direct URL is cheaper —
 * no base64 inflation, and the browser caches it — but it is also the one
 * thing the desktop renderer loads over plain HTTP rather than over the
 * IPC, so when the webview refuses it every cover in the app goes blank
 * while the engine reports a healthy 200. These go over the channel the
 * rest of the app already uses.
 *
 * Returns null rather than throwing: the caller's next step is a glyph
 * either way, and a rejected promise here is not an app error.
 */
export async function appIconDataUrl(
  transferAddr: string,
  titleId: string,
  size?: IconSize,
): Promise<string | null> {
  const addr = toMgmtAddr(transferAddr);
  const key = appIconKey(addr, titleId, size);
  const hit = getCachedIcon(key);
  if (hit) return hit;
  try {
    const url = await invoke<string>("ps5_app_icon_data", {
      addr,
      titleId,
      size: size ?? null,
    });
    if (typeof url === "string" && url.startsWith("data:")) {
      setCachedIcon(key, url);
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

/** Folder cover art as a `data:` URL. See {@link appIconDataUrl}. */
export async function gameIconDataUrl(
  transferAddr: string,
  path: string,
  size?: IconSize,
): Promise<string | null> {
  const addr = toMgmtAddr(transferAddr);
  const key = gameIconKey(addr, path, size);
  const hit = getCachedIcon(key);
  if (hit) return hit;
  try {
    const url = await invoke<string>("ps5_game_icon_data", { addr, path, size: size ?? null });
    if (typeof url === "string" && url.startsWith("data:")) {
      setCachedIcon(key, url);
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

/** Enumerate PS5 storage volumes. Routes through the engine's mgmt-port
 *  FS_LIST_VOLUMES call. `is_placeholder: true` means the OS exposed a
 *  tiny stub (tmpfs) where a drive *could* mount but nothing real is
 *  there — e.g. `/mnt/ext0` when no external is actually attached. UI
 *  should flag those differently from real mounts. */
export async function fetchVolumes(transferAddr: string): Promise<Volume[]> {
  const addr = toMgmtAddr(transferAddr);
  const res = await invoke<{ volumes?: Volume[] }>("ps5_volumes", { addr });
  return Array.isArray(res?.volumes) ? res.volumes : [];
}

/** Pick the volume a given on-PS5 destination path belongs to by
 *  longest-prefix match. E.g. for `dest = "/mnt/ext0/games/big.pkg"`
 *  and a volume list containing `/`, `/data`, `/mnt/ext0`, we pick
 *  `/mnt/ext0` (the deepest mount that's a prefix of the dest). Returns
 *  `null` when no volume covers the path — caller should treat that as
 *  "unknown free space" and skip the pre-flight check rather than
 *  refusing the upload outright. */
export function volumeForPath(
  volumes: readonly Volume[],
  destPath: string,
): Volume | null {
  let best: Volume | null = null;
  for (const v of volumes) {
    if (!v.path) continue;
    // Match either an exact path or a path with the volume as its
    // strict prefix segment. A volume `/data` should match
    // `/data/foo` but NOT `/database/foo`.
    const sep = v.path.endsWith("/") ? "" : "/";
    const isPrefix =
      destPath === v.path || destPath.startsWith(`${v.path}${sep}`);
    if (!isPrefix) continue;
    if (!best || v.path.length > best.path.length) best = v;
  }
  return best;
}

export interface FreeSpaceCheck {
  /** Volume the destination resolves to. `null` if none of the
   *  reported volumes prefix the path — pre-flight skipped. */
  volume: Volume | null;
  /** Bytes free on the resolved volume. `null` when `volume` is
   *  null. */
  freeBytes: number | null;
  /** True iff `freeBytes !== null` AND `freeBytes < requiredBytes`. */
  insufficient: boolean;
  /** Bytes the caller needs to free up. 0 when sufficient or
   *  unknown. */
  shortBy: number;
}

/** Pre-flight check: does the destination drive have enough room for
 *  `requiredBytes`? Returns a structured result the caller can render
 *  as either a hard block ("free up X more bytes") or a soft warning
 *  ("we couldn't determine free space, proceeding anyway").
 *
 *  Defensive on errors — a `ps5_volumes` failure resolves to a
 *  "unknown" result, not an exception, so a missing payload or
 *  network blip doesn't gate the user out of an upload they could
 *  have completed. */
export async function checkDestinationFreeSpace(
  transferAddr: string,
  destPath: string,
  requiredBytes: number,
): Promise<FreeSpaceCheck> {
  try {
    const volumes = await fetchVolumes(transferAddr);
    const volume = volumeForPath(volumes, destPath);
    if (!volume) {
      return { volume: null, freeBytes: null, insufficient: false, shortBy: 0 };
    }
    const freeBytes = volumeAllocatableBytes(volume);
    const insufficient = freeBytes < requiredBytes;
    return {
      volume,
      freeBytes,
      insufficient,
      shortBy: insufficient ? requiredBytes - freeBytes : 0,
    };
  } catch {
    // Network blip / payload unreachable — degrade to "unknown" so
    // the caller doesn't refuse an upload that might succeed.
    return { volume: null, freeBytes: null, insufficient: false, shortBy: 0 };
  }
}

// `toMgmtAddr` migrated to `lib/addr.ts::mgmtAddr` in 2.12.0 — see
// the head of that module for the rationale (canonical address helpers,
// kills the "two `toMgmtAddr` with different signatures" footgun).
// The shim below is kept as a local re-export so the existing
// `toMgmtAddr(transferAddr)` call sites in this file compile without
// every line being touched in this PR. New code should import
// `mgmtAddr` directly from `lib/addr`.
import { mgmtAddr as _mgmtAddr } from "../lib/addr";
const toMgmtAddr = _mgmtAddr;

/** Probe the destination on the PS5 to decide whether to show the
 *  Override/Resume/Cancel dialog.
 *
 *  - Folder mode (isFolder=true): list `path` and report how many
 *    entries are in it.
 *  - File mode (isFolder=false): stat `path` itself. A listing of its
 *    parent stops at one page, which hides a file past entry 256.
 *
 *  `{exists: false}` means the path is really not there. Any other failure
 *  rejects: "couldn't look" must not read as "nothing to overwrite".
 *  `more` is set when a folder holds more than the one page counted. */
export async function probeDestination(
  transferAddr: string,
  path: string,
  isFolder: boolean,
): Promise<DestinationProbe> {
  const addr = toMgmtAddr(transferAddr);
  try {
    if (!isFolder) {
      const st = await fetchConsoleStat(addr, path);
      return { exists: true, entryCount: 1, totalBytes: st.size };
    }
    const res = await invoke<{
      entries?: Array<{ name?: string; size?: number; kind?: string }>;
      truncated?: boolean;
    }>("ps5_list_dir", { addr, path, offset: 0, limit: 256 });
    const entries = res.entries ?? [];
    const totalBytes = entries.reduce(
      (acc, e) => acc + (typeof e.size === "number" ? e.size : 0),
      0,
    );
    return { exists: true, entryCount: entries.length, totalBytes, more: res.truncated === true };
  } catch (e) {
    // Only "not there" says it is clear. A console that did not answer says nothing, and
    // reading that as clear overwrites an existing file unasked.
    if (isPathMissingError(e)) return { exists: false, entryCount: 0, totalBytes: 0 };
    throw e;
  }
}


export type JobStatus = "running" | "done" | "failed";

export interface PlannedFile {
  rel_path: string;
  size: number;
}

/** Where a staged job (an FPKG build) stands: its stage and that stage's own bytes. */
export interface JobStageSnapshot {
  /** "check" | "plan" | "compress" | "write" | "verify" for a build. */
  id: string;
  index: number;
  count: number;
  done: number;
  total: number;
}

export interface JobSnapshot {
  status: JobStatus;
  /** Present on a running job that reports stages (an FPKG build). */
  stage?: JobStageSnapshot;
  /** A running Workshop job (a conversion or an extraction) can be paused. */
  pausable?: boolean;
  /** The Workshop job is paused: its workers wait, using no processor or disk. */
  paused?: boolean;
  /** All the time the Workshop job has spent paused so far (ms). */
  paused_ms?: number;
  /** The job id in hex (an FPKG build reuses the field for its content id). */
  tx_id_hex?: string;
  started_at_ms?: number;
  elapsed_ms?: number;
  /** Bytes sent so far. Populated for `running` (live counter, 200 ms cadence)
   *  AND `done` (the job's final count). */
  bytes_sent?: number;
  /** Populated for `running` only — total expected bytes so the UI can
   *  render percent + ETA. Pre-computed from source size at job start. */
  total_bytes?: number;
  /** How many files the running job plans to send. The list itself is not in
   *  the snapshot (it can be megabytes); `fetchJobFiles` (lib/jobFiles) reads it
   *  once. Absent when the job has no list. */
  files_count?: number;
  /** Reconcile-mode skip counts. 0 for plain uploads. */
  skipped_files?: number;
  skipped_bytes?: number;
  /** A running resumed upload: the bytes the console already held when the job opened (files
   *  in place plus the durable part of an unfinished file). Already counted in `bytes_sent`;
   *  take it off for this run's speed. Absent on a fresh upload and on older engines. */
  resumed_bytes?: number;
  /** Files read from the source so far (running multi-file uploads): one bump
   *  per source file as the sender takes it up. Smoother than deriving a file
   *  count from bytes_sent, which jumps in large steps on folders of many
   *  small files. `undefined` (or 0) means the upload path doesn't report it;
   *  the UI falls back to its size-derived estimate. */
  files_processing?: number;
  /** Files the console has made durable so far (AVA1's durable-file count: each
   *  file is fsynced and renamed into place before it counts). The UI shows it
   *  as "Finalized N of M files" on the running banner. `undefined` (or 0)
   *  until the console reports its first durable file; the UI then falls back
   *  to the plain "Finalizing on PS5…" pill. */
  files_finalized?: number;
  /** Total files the job will make durable: the denominator for
   *  `files_finalized`. 0 when the job does not know it yet. */
  files_finalizing_total?: number;
  /** Bytes the console has made durable so far. A second progress dimension
   *  beside the file count, useful when file sizes vary wildly. */
  bytes_finalized?: number;
  /** The sending phase when it is not plain sending: `"skipping"` while a 7z/RAR
   *  resume discards data the console already has. Absent otherwise (and on engines
   *  that do not report it). Contract: protocol/ps5upload-ava1/PROFILE.md §8. */
  phase?: string;
  /** Skipping progress: bytes decoded so far and bytes to skip in all. */
  skip_done_bytes?: number;
  skip_total_bytes?: number;
  /** What limits the transfer (AVA1's words: "network", "source", "console drive",
   *  "console workers", "console memory", "none"). Live on a running job when the
   *  engine reports it; a finished job carries it in `commit_ack`. */
  bottleneck?: string;
  /** True while files are still settling on the console after the job finished
   *  ("Finishing on the console"). Absent until the engine sends it. */
  settling?: boolean;
  /** While `settling`: files the console still has to make permanent, and the most it had.
   *  Absent on engines that do not send the counts. */
  settle_files_left?: number;
  settle_files_total?: number;
  /** A folder download: the PS5 still goes through the folder. Sent once it has taken a second. */
  reading_folder?: boolean;
  /** A download: every byte has arrived, and this computer still makes the files permanent. How
   *  many it has left, and the most it had. Sent once it has taken a second. */
  saving?: boolean;
  save_files_left?: number;
  save_files_total?: number;
  /** Once the console has acknowledged every byte (#873): milliseconds since then, and
   *  milliseconds since it last confirmed anything new (a durable byte, a finished file, a file
   *  saved in place). Absent while bytes are still on their way and on older engines. */
  all_sent_ms?: number;
  console_quiet_ms?: number;
  /** A console-to-console copy (#433): "direct" between the consoles or "relay" through this
   *  computer, and why not direct. Absent until the route is known (and on other jobs). */
  route?: string;
  route_reason?: string;
  /** A console with a USB Ethernet adapter: the network this transfer takes, "usb" (the
   *  adapter's own address) or "console" (its own network), and the adapter's link speed in
   *  Mbit/s. Absent for a console that never reported an adapter (and on older engines). */
  link?: "usb" | "console";
  link_mbps?: number;
  /** The final status of a finished job (AVA1: protocol, files, bytes, bottleneck, ...). */
  commit_ack?: { bottleneck?: string } & Record<string, unknown>;
  /** Files actually sent (Done only). */
  files_sent?: number;
  dest?: string;
  error?: string;
  /** Machine-parseable error category. Populated alongside `error` when the
   *  failure came from the console (a refusal or an AVA1 job failure) or is one
   *  the engine names (`helper_not_ava1`, `not_paired`, `zip_unsupported`, ...).
   *  UI uses this for humanized rendering (e.g. `insufficient_space` → "PS5 is
   *  out of free space"). `undefined` for local-side errors — fall back to
   *  `error` text. */
  error_reason?: string;
  /** Human-readable detail from the console's refusal. Often pinpoints the
   *  on-PS5 path or underlying errno. Shown as a secondary line under the
   *  humanized title. */
  error_detail?: string;
  /** The console the failure came from, when the engine names one (a PS5 to PS5 relay talks
   *  to two: the failure may be the source's, not the destination the caller polls
   *  against). A not-paired failure opens THIS console's pairing dialog. */
  error_console?: string;
  /** The figures behind a refusal for lack of room. {@link jobStatus} words them in the user's
   *  language into `error` and `error_detail`, which hold English when they come from the engine. */
  error_space?: SpaceRefusal;
}

/** Why an upload does not fit (engine `SpaceRefusal`). */
export interface SpaceRefusal {
  /** What the engine calls the drive: the destination, or its mount path. */
  volume: string;
  /** What the upload must still allocate, after crediting what the console already has. */
  need_bytes: number;
  /** What it may allocate: free space less the margin and other uploads' promises. */
  avail_bytes: number;
  free_bytes: number;
  reserve_bytes: number;
  /** Promised to other uploads running now, already taken off `avail_bytes`. */
  promised_bytes: number;
  /** Already on the console and reused. */
  reused_bytes: number;
  /** The destination is inside an attached disk image. */
  image: boolean;
  /** The console ran out of room after the check had admitted the job. */
  late: boolean;
}

function withVars(text: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((t, [k, v]) => t.split(`{${k}}`).join(v), text);
}

/** A refusal for lack of room, in the user's language. */
export function describeSpaceRefusal(s: SpaceRefusal): string {
  const vars = {
    volume: s.volume,
    need: formatBytes(s.need_bytes),
    avail: formatBytes(s.avail_bytes),
    free: formatBytes(s.free_bytes),
    reserve: formatBytes(s.reserve_bytes),
    promised: formatBytes(s.promised_bytes),
    reused: formatBytes(s.reused_bytes),
  };
  const parts: string[] = [];
  if (s.late) {
    parts.push(
      s.image
        ? trStatic(
            "joberr.space_late_image",
            "The image ran out of room during this upload. It needed {need} more, and {avail} was free when this was checked. The partial upload is kept. Delete a file in the image, then retry.",
          )
        : trStatic(
            "joberr.space_late",
            "{volume} ran out of room during this upload. It needed {need} more, and {avail} could be used when this was checked. PS5 internal storage holds back about a fifth more than is written, so less fits than its free space suggests. The partial upload is kept, so free some space and retry to resume.",
          ),
    );
  } else if (s.image) {
    parts.push(
      trStatic(
        "joberr.space_image",
        "This upload needs {need} more, but only {avail} is free in the image. Replacing a file needs room for the new copy while the old one is still there. Delete the old file first, or change the files where the image was made and rebuild it.",
      ),
    );
  } else {
    parts.push(
      trStatic(
        "joberr.space_drive",
        "{volume} needs {need} more for this upload, but only {avail} can be used ({free} free, {reserve} kept back).",
      ),
    );
  }
  if (s.promised_bytes > 0) {
    parts.push(
      trStatic(
        "joberr.space_promised",
        "{promised} is set aside for other uploads running now.",
      ),
    );
  }
  if (s.reused_bytes > 0) {
    parts.push(
      trStatic(
        "joberr.space_reused",
        "{reused} of this upload is already on the console and will be reused.",
      ),
    );
  }
  return parts.map((p) => withVars(p, vars)).join(" ");
}

/** Job-failure exception carrying the structured `error_reason` +
 *  `error_detail` from a failed `JobSnapshot`. Callers should catch
 *  this in preference to a plain `Error` when they want to surface
 *  the humanized message; `instanceof UploadJobError` lets the UI
 *  branch on whether structured fields are available. */
export class UploadJobError extends Error {
  reason?: string;
  detail?: string;
  constructor(message: string, reason?: string, detail?: string) {
    super(message);
    this.name = "UploadJobError";
    this.reason = reason;
    this.detail = detail;
  }
}

/** Humanize a payload's `error_reason` token into a one-line message
 *  the user can act on. Returns `null` when the reason is unknown
 *  (caller falls back to the raw `error` field). The hint is paired
 *  in the UI with the raw `error_detail` for diagnostic depth. */
export function humanizeJobErrorReason(
  reason: string | undefined,
  /** The text sits next to Replace / Upload somewhere else (a failed upload row in the queue),
   *  so it may name them. Everywhere else the neutral wording is used. */
  opts?: { conflictActions?: boolean },
): string | null {
  if (!reason) return null;
  // Mid-transfer write failure from the payload's direct-write path. The
  // payload sends `fs_write_failed_errno_<N>` (e.g. 28=ENOSPC, 27=EFBIG)
  // — previously these write failures closed the socket with no error
  // frame, so the app showed the misleading "PS5 stopped responding /
  // crashed" message. Map the disk-space codes pointedly; anything else
  // (and the bare `fs_write_failed` fallback) gets generic guidance.
  if (reason.startsWith("fs_write_failed")) {
    if (
      reason === "fs_write_failed_errno_28" ||
      reason === "fs_write_failed_errno_27"
    ) {
      return trStatic(
        "joberr.fs_write_failed_no_space",
        "The destination drive ran out of space (or the file is too big for that filesystem). Free space on the PS5 / external drive — or pick a different destination — then click Retry.",
      );
    }
    return trStatic(
      "joberr.fs_write_failed",
      "The PS5 couldn't write to the destination mid-transfer — most often the drive filled up or an external drive disconnected. Check free space / reconnect the drive, then click Retry (the upload resumes from where it stopped).",
    );
  }
  const refused = /^ava1_refused_(\d+)$/.exec(reason);
  if (refused) {
    return trStatic(
      "joberr.ava1_refused",
      "The PS5 refused this request (code {code}). Retry; if it repeats, update the helper and this app to the same version and include the code in a bug report.",
    ).replace("{code}", refused[1]);
  }
  switch (reason) {
    case "ava1_damaged":
      return trStatic(
        "joberr.ava1_damaged",
        "The data was damaged on the way between this computer and the PS5 again and again, so the transfer stopped. Try another network cable or port, turn off any VPN, and test this computer's memory. Then try again.",
      );
    case "ava1_verify_failed":
      return trStatic(
        "joberr.ava1_verify_failed",
        "A file kept coming out different on the PS5's drive from what was sent, so the transfer stopped. Try again; if it happens again, the drive may be failing, or another app on the PS5 may be changing the file.",
      );
    case "ava1_file_too_large":
      return trStatic(
        "joberr.file_too_large",
        "This file is too big for the destination drive's format: FAT32 holds at most 4 GiB per file. Use a drive formatted as exFAT, or the PS5's internal storage.",
      );
    case "unfinished_mismatch":
      return trStatic(
        "joberr.unfinished_mismatch",
        "This folder does not have the same files as the unfinished upload (other names, sizes or number of files). Pick the folder it was sent from, or a copy of it.",
      );
    case "unfinished_not_found":
      return trStatic(
        "joberr.unfinished_not_found",
        "The PS5 no longer has this unfinished upload. Send the folder again as a new upload.",
      );
    case "unfinished_running":
      return trStatic(
        "joberr.unfinished_running",
        "This upload is being sent right now. Wait for it to stop, then try again.",
      );
    case "source_missing":
      return trStatic(
        "joberr.source_missing",
        "The folder to send is not there any more. If it is on an external drive or a share, connect it again, then retry.",
      );
    case "source_read_failed":
      return trStatic(
        "joberr.source_read_failed",
        "A file could not be read on this computer. If it is on an external drive or a share, check that it is still connected, then retry. What already reached the PS5 is kept.",
      );
    case "preflight_insufficient_space":
      return trStatic(
        "joberr.preflight_insufficient_space",
        "The destination drive doesn't have enough free space for this file. Free up space on the PS5 (Settings → Storage) or pick a different destination, then click Retry.",
      );
    case "preflight_insufficient_space_image":
      return trStatic(
        "joberr.preflight_insufficient_space_image",
        "This folder is inside a game image, and the image doesn't have enough free space for this file. An image keeps only a little spare room, so freeing space on the PS5 doesn't help.",
      );
    case "direct_staged_file_missing":
      return trStatic(
        "joberr.direct_staged_file_missing_v2",
        "This upload had already finished, so there was nothing left to publish — and the file on the PS5 is now missing or the wrong size. Upload it again and choose Replace rather than Resume.",
      );
    case "direct_writer_io_error":
      return trStatic(
        "joberr.direct_writer_io_error",
        "The PS5 ran out of free space (or an external drive disconnected) while writing the file. Free up space on the destination drive and click Retry — the upload resumes from where it stopped.",
      );
    case "direct_tx_corrupt":
      return trStatic(
        "joberr.direct_tx_corrupt",
        "The PS5 detected protocol corruption on this transfer. Restart the payload from the Send Payload tab and retry.",
      );
    case "packed_unsupported":
      return trStatic(
        "joberr.packed_unsupported",
        "The PS5 helper rejected a packed transfer — this happens with an outdated payload when a folder upload comes down to a single small file (e.g. a Resume of a game with many tiny files). Update ps5upload to the latest version, re-send the payload from the Send Payload tab, then retry.",
      );
    case "size_mismatch":
    case "shards_incomplete":
    case "spool_apply_failed":
      return trStatic(
        "joberr.size_mismatch_v2",
        "The transfer didn't finish before being interrupted — a file on the PS5 is incomplete, so it wasn't published (your old copy, if any, is untouched). This usually means the PS5 went into rest mode or lost power mid-upload. Keep the console awake (Settings → System → Power Saving → Set Time Until PS5 Turns Off), then re-run this item — Resume now re-sends only the missing files, or choose Replace for a clean copy.",
      );
    case "ava1_stalled":
      return trStatic(
        "joberr.ava1_stalled",
        "The transfer stopped making progress (the source stopped sending data). Retry; if it repeats, check the source drive or network share.",
      );
    case "ava1_no_progress":
      return trStatic(
        "joberr.ava1_no_progress",
        "No data got through to or from the PS5 for 10 minutes, so the transfer stopped. The connection probably keeps breaking. Check the network between the PS5 and the computer PS5Upload runs on, with a cable if you can, then try again.",
      );
    case "fs_delete_path_not_allowed":
    case "fs_mkdir_path_not_allowed":
    case "fs_list_dir_path_denied":
      return trStatic(
        "joberr.fs_delete_path_not_allowed",
        "PS5 refused access to that path. Use /data/, /user/, or a mounted /mnt/ext*, /mnt/usb* path.",
      );
    case "fs_read_path_not_allowed":
      return trStatic(
        "joberr.fs_read_path_not_allowed",
        'This file is in a read-only system partition that\'s normally blocked. Enable Settings → "Allow downloading system files" to download from /system, /system_data, and other protected paths.',
      );
    // An archive the uploader cannot stream (the same decoding crates the retired transport
    // used, so nothing a fallback once handled is lost). Reasons: the engine's own
    // `zip_unsupported` / `7z_unsupported` / `rar_unsupported`, and the source-level
    // `ava1_7z_unsupported`, `ava1_7z_unsupported_layout`, `ava1_rar_unsupported`.
    case "zip_unsupported":
    case "ava1_zip_unsupported":
      return trStatic(
        "joberr.zip_unsupported",
        "This .zip uses something the uploader can't stream (encryption, a compression method other than Deflate, Zstandard or Stored, or an unsafe or duplicate file path). Extract it on your computer and upload the folder instead.",
      );
    case "7z_unsupported":
    case "ava1_7z_unsupported":
      return trStatic(
        "joberr.sevenz_unsupported",
        "This .7z uses a compression method or feature the uploader can't stream. Extract it on your computer and upload the folder instead.",
      );
    case "7z_unsupported_layout":
    case "ava1_7z_unsupported_layout":
      return trStatic(
        "joberr.sevenz_unsupported_layout",
        "This .7z keeps directories or empty files between its files inside one solid block, a layout the uploader can't stream. Re-pack it with 7-Zip, or extract it and upload the folder.",
      );
    case "rar_unsupported":
    case "ava1_rar_unsupported":
      return trStatic(
        "joberr.rar_unsupported",
        "This .rar has duplicate or unsafe file paths, or a feature the uploader can't stream. Extract it on your computer and upload the folder instead.",
      );
    // AVA1-era reasons (engine ps5upload-ava1 upload/download/copy/console, mgmt seam).
    case "ava1_busy":
    case "ava1_open_timeout":
      return trStatic(
        "joberr.ava1_busy",
        "The PS5 helper is busy and did not accept this transfer in time. Wait for its other work to finish, then click Retry.",
      );
    // Console to console (#444).
    case "ava1_taken_over":
      return trStatic(
        "joberr.ava1_taken_over",
        "Another device took over this send; it continues there.",
      );
    case "ava1_shared_jobs_unsupported":
      return trStatic(
        "joberr.ava1_shared_jobs_unsupported",
        "Another device is still running this send. Taking it over (or watching it) while it runs needs the newer helper on both consoles: update them, or pause the send on that device first.",
      );
    case "ava1_cannot_watch":
      return trStatic(
        "joberr.ava1_cannot_watch",
        "This send goes through the other device, so it can be taken over but not watched.",
      );
    case BLOCKED_HERE:
      return blockedHereText();
    case "ava1_unreachable":
      return trStatic(
        "joberr.ava1_unreachable",
        "The PS5 could not be reached. Check that it is on and on the same network, and that the helper is running, then click Retry.",
      );
    case "console_rest_mode":
      return trStatic(
        "joberr.console_rest_mode",
        "The PS5 is in rest mode. Wake it, and the transfer carries on from where it stopped.",
      );
    case "ava1_no_space":
      return trStatic(
        "joberr.fs_write_failed_no_space",
        "The destination drive ran out of space (or the file is too big for that filesystem). Free space on the PS5 / external drive — or pick a different destination — then click Retry.",
      );
    case "ava1_not_allowed":
      return trStatic(
        "joberr.fs_delete_path_not_allowed",
        "PS5 refused access to that path. Use /data/, /user/, or a mounted /mnt/ext*, /mnt/usb* path.",
      );
    case "ava1_path_link":
      return trStatic(
        "joberr.ava1_path_link",
        "A folder inside the destination on the PS5 is a shortcut (a symbolic link) or a file, so PS5Upload won't write through it. Pick a different destination, or remove that item on the PS5, then click Retry.",
      );
    case "ava1_local_path":
      return trStatic(
        "joberr.ava1_local_path",
        "A folder inside the download folder on this computer is a shortcut (a symbolic link) or a file, so PS5Upload won't write through it. Pick a different folder, then click Retry.",
      );
    case "ava1_unfinished_there":
      return trStatic(
        "joberr.ava1_unfinished_there",
        "Files of an unfinished upload are still in that place on the PS5, so nothing was sent. Continue or delete it under “Unfinished uploads on this PS5” on the Upload page. If it isn't listed there, another computer started it.",
      );
    case "ava1_exists":
      return opts?.conflictActions
        ? trStatic(
            "joberr.ava1_exists_v2",
            "Something with this name is already in that folder on the PS5, so nothing was sent. Replace it, or upload somewhere else.",
          )
        : trStatic(
            "joberr.ava1_exists_plain",
            "Something with this name is already in that folder on the PS5, so nothing was sent.",
          );
    case "ava1_commit_exists":
      return opts?.conflictActions
        ? trStatic(
            "joberr.ava1_commit_exists_v2",
            "Everything was sent, but a copy with this name is already in that folder on the PS5, so this one wasn't put in place. Replace it, or upload somewhere else.",
          )
        : trStatic(
            "joberr.ava1_commit_exists_plain",
            "Everything was sent, but a copy with this name is already in that folder on the PS5, so this one wasn't put in place.",
          );
    case "ava1_cross_device":
    case "ava1_commit_cross_device":
      return trStatic(
        "joberr.ava1_cross_device",
        "The destination is on a different drive than the staging area, so the PS5 could not move the file into place. Pick a destination on the same drive, or upload to the internal drive first.",
      );
    case "ava1_wrong_console":
      return trStatic(
        "joberr.ava1_wrong_console",
        "The device at this address is not the PS5 this app paired with. Check the address, or pair with this console again.",
      );
    case "ava1_no_identity":
      return trStatic(
        "joberr.ava1_no_identity",
        "This app has no pairing identity yet. Pair it with the PS5 from the Connection screen, then retry.",
      );
    case "zip_read_error":
      return trStatic(
        "joberr.zip_read_error",
        "The .zip could not be read (the file or its drive may have gone away mid-read). Check the source is still connected, then click Retry.",
      );
    case "ava1_zip_corrupt":
      return trStatic(
        "joberr.ava1_zip_corrupt",
        "This .zip could not be read: it is damaged or incomplete. Download it again or re-create it, then retry.",
      );
    case "ava1_7z_corrupt":
      return trStatic(
        "joberr.ava1_7z_corrupt",
        "This .7z could not be read: it is damaged or incomplete. Download it again or re-create it, then retry.",
      );
    case "ava1_7z_encrypted":
      return trStatic(
        "joberr.ava1_7z_encrypted",
        "This .7z is encrypted, which the uploader cannot stream. Extract it on your computer and upload the folder instead.",
      );
    case "ava1_7z_unsafe_path":
      return trStatic(
        "joberr.ava1_7z_unsafe_path",
        "This .7z contains a file path that is unsafe (it leaves its own folder). Extract it on your computer and upload the folder instead.",
      );
    // A tar (plain or compressed) or a lone .zst (engine ps5upload-ava1 upload.rs `tar_failure`).
    case "tar_read_error":
      return trStatic(
        "joberr.tar_read_error",
        "The archive could not be read (the file or its drive may have gone away mid-read). Check the source is still connected, then click Retry.",
      );
    case "ava1_tar_corrupt":
      return trStatic(
        "joberr.ava1_tar_corrupt",
        "This archive could not be read: it is damaged or incomplete. Download it again or re-create it, then retry.",
      );
    case "ava1_tar_unsafe_path":
      return trStatic(
        "joberr.ava1_tar_unsafe_path",
        "This archive contains a file path that is unsafe (it leaves its own folder). Extract it on your computer and upload the folder instead.",
      );
    case "ava1_tar_unsupported":
      return trStatic(
        "joberr.ava1_tar_unsupported",
        "This archive holds something the uploader can't unpack (a sparse file, two names that differ only in case, or one volume of a multi-volume tar). Extract it on your computer and upload the folder instead.",
      );
    case "ava1_tar_memory":
      return trStatic(
        "joberr.ava1_tar_memory",
        "This archive was compressed with a larger memory window (zstd --long) than this device allows for unpacking. Upload it from a computer with more memory, or compress it again without --long.",
      );
    case "rar_password_required":
    case "rar_password_wrong":
    case "ava1_rar_password_required":
    case "ava1_rar_password_wrong":
      return trStatic(
        "joberr.rar_password",
        "This .rar needs a password, or the password given was wrong. Enter the correct password and retry.",
      );
    case "ava1_rar_large_dictionary":
      return trStatic(
        "err_rar_large_dict",
        "This RAR archive was packed by RAR 7 with a dictionary of more than 4 GB, which PS5Upload can't unpack. Unpack it on your computer and upload the folder instead.",
      );
    case "ava1_rar_reader":
      return trStatic(
        "err_rar_reader",
        "The part of PS5Upload that reads RAR archives stopped or didn't start. That doesn't mean the archive is damaged. Try again; if it happens again, unpack the archive on your computer and upload the folder instead.",
      );
    case "ava1_rar_corrupt":
    case "ava1_rar_missing_volume":
    case "ava1_rar_reordered":
    case "ava1_rar_failed":
      return trStatic(
        "joberr.rar_corrupt",
        "This .rar is damaged, or some of its parts are missing or out of order. Make sure every part is present, then retry.",
      );
    case "ava1_copy_lost":
      return trStatic(
        "joberr.ava1_copy_lost",
        "The PS5 lost track of this copy (the helper restarted or the connection dropped). Click Retry to start it again.",
      );
    case "ava1_copy_failed":
      return trStatic(
        "joberr.ava1_copy_failed",
        "The PS5 could not finish copying. Check free space and that the source and destination are still available, then retry.",
      );
    case "ava1_local_io":
      return trStatic(
        "joberr.ava1_local_io",
        "This computer could not write the downloaded file. Check the destination folder's permissions and free space, then retry.",
      );
    case "ava1_bad_manifest":
      return trStatic(
        "joberr.ava1_bad_manifest",
        "The PS5 sent a file list this app could not understand. Update the helper and this app to the same version, then retry.",
      );
    case "helper_not_ava1":
      return trStatic(
        "joberr.helper_not_ava1",
        "The PS5 helper is not running. Send it from the Connection screen, then retry.",
      );
    case "ava1_not_paired":
    case "not_paired":
      return trStatic(
        "joberr.not_paired",
        "This PS5 has not accepted this app yet. Pair them (the Pair… button), then retry.",
      );
    case "helper_starting":
      return trStatic(
        "joberr.helper_starting",
        "The PS5 helper is still starting. Wait a few seconds, then retry.",
      );
    case "ava1_failed":
      return trStatic(
        "joberr.ava1_failed",
        "The PS5 helper started but its transfer server did not. Restart the console, then retry.",
      );
    case "helper_not_running":
      return trStatic(
        "joberr.helper_not_running",
        "No helper is running on the PS5. Send it from the Connection screen, then retry.",
      );
    case "tx_table_full":
      return trStatic(
        "joberr.tx_table_full",
        "Too many simultaneous transfers in flight on the PS5. Wait for some to finish or restart the payload.",
      );
    default:
      return null;
  }
}

export async function jobStatus(
  jobId: string,
  /** The console the job runs against, when known: a not-paired failure opens THAT
   *  console's pairing dialog. Without it the failure opens nothing. */
  host?: string,
): Promise<JobSnapshot> {
  // Whoever polls a job is following it: the running-jobs banner must not
  // offer it as an orphan.
  noteJobWatched(jobId);
  const raw = await invoke<Record<string, unknown>>("job_status", { jobId });
  // Cheap shape validation. If the Rust side ever returns a non-snapshot
  // payload (e.g., an error envelope we forgot to map to a thrown
  // exception), `status` would be missing and every `=== "done"` /
  // `=== "failed"` branch would silently fall through to the running
  // path — the UI would spin forever on a dead job. Throwing here makes
  // that misconfiguration surface as a visible error.
  const status = typeof raw?.status === "string" ? raw.status : undefined;
  if (status !== "running" && status !== "done" && status !== "failed") {
    throw new Error(
      `job_status returned unexpected shape (missing/invalid status): ${JSON.stringify(raw).slice(0, 200)}`,
    );
  }
  if (status === "failed") {
    // A transfer that died because the console has not accepted this app opens the pairing dialog.
    const named = (raw as { error_console?: unknown }).error_console;
    reportIfNotPaired(
      (raw as { error_reason?: unknown }).error_reason ?? raw.error,
      typeof named === "string" && named.trim() ? named : host,
    );
    // Every screen shows `error` or `error_detail`: the engine's figures become the user's
    // language here, once, instead of the engine's English sentence.
    const space = (raw as { error_space?: SpaceRefusal }).error_space;
    if (space) {
      const text = describeSpaceRefusal(space);
      return { ...raw, error: text, error_detail: text } as unknown as JobSnapshot;
    }
    // The connection never left this computer: not "the PS5 could not be reached" (#1450).
    const why = connectionBlockedText(typeof raw.error === "string" ? raw.error : null);
    if (why) return { ...raw, error: why, error_reason: BLOCKED_HERE, error_detail: raw.error } as unknown as JobSnapshot;
  }
  return raw as unknown as JobSnapshot;
}

/** Truly stop a running transfer job. The engine flips its cancel flag and the
 *  transfer aborts at its next shard boundary (partial tx left resumable).
 *  Idempotent + best-effort: a finished/unknown job just returns cancelled:false. */
export async function jobCancel(jobId: string): Promise<void> {
  await invoke("job_cancel", { jobId });
}

/** Hold a running Workshop job (a conversion or an extraction) where it is; its workers stop at
 *  their next chunk until {@link jobResume}. Rejects when the job is over or cannot pause. */
export async function jobPause(jobId: string): Promise<void> {
  await invoke("job_pause", { jobId });
}

/** Let a paused Workshop job go on. */
export async function jobResume(jobId: string): Promise<void> {
  await invoke("job_resume", { jobId });
}

export async function waitForJob(
  jobId: string,
  intervalMs = 500,
): Promise<JobSnapshot> {
  while (true) {
    const snap = await readWithRetries(() => jobStatus(jobId));
    if (snap.status === "done") return snap;
    if (snap.status === "failed") {
      throw new UploadJobError(
        snap.error ?? "job failed",
        snap.error_reason,
        snap.error_detail,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export interface EngineLogEntry {
  seq: number;
  ts_ms: number;
  level: "info" | "warn" | "error" | string;
  msg: string;
  /** The line's category (engines from 11.5 on): rp, install, helper, ... ("general" when none). */
  cat?: string;
}

export interface EngineLogsTail {
  entries: EngineLogEntry[];
  next_seq: number;
  /** The newest line's number (engines from 13.1.53): below the cursor, the engine restarted. */
  latest_seq?: number;
}

/** Pull new engine log lines since the last-seen seq. Response includes
 *  `next_seq` to feed into the next call for incremental polling. */
export async function engineLogsTail(since: number): Promise<EngineLogsTail> {
  const raw = await invoke<Record<string, unknown>>("engine_logs_tail", {
    since,
  });
  return raw as unknown as EngineLogsTail;
}

/** Locate the `ps5upload.elf` bundled with the app (dev: repo `payload/`,
 *  prod: Tauri Resources). Throws if not built yet. */
export async function bundledPayloadPath(): Promise<string> {
  const resp = await invoke<{ ok: boolean; path?: string; error?: string }>(
    "payload_bundled_path",
  );
  if (!resp.ok || !resp.path) {
    throw new Error(resp.error ?? "payload_bundled_path failed");
  }
  return resp.path;
}

/** Overwrite a copy of the helper the console keeps for boot (an autoloader folder,
 *  Payload Manager's storage) with this app's helper (#540). The engine refuses any path
 *  that is not an existing `ps5upload*.elf` in a boot folder. `localPath`: the desktop
 *  app's bundled ELF; without it the engine uses its own. */
export async function helperReplaceCopy(
  host: string,
  path: string,
  localPath?: string | null,
  /** Keep the copy being replaced beside it as `<path>.prev` (lib/helperAtBoot). */
  keepPrevious = false,
): Promise<"updated" | "unchanged" | "not_found"> {
  const res = await fetch(`${getEngineUrl()}/api/ps5/helper/replace-copy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      addr: host,
      path,
      local_path: localPath ?? null,
      ...(keepPrevious ? { keep_previous: true } : {}),
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error || `request failed (${res.status})`);
  if (body.ok && body.status === "unchanged") return "unchanged";
  if (body.ok) return "updated";
  if (body.error === "not_found") return "not_found";
  // The stored copy is a newer helper (another device's, or this app's before a downgrade): the
  // engine leaves it (12.6.15), and so is it reported, as nothing to do.
  if (body.error === "newer_copy") return "unchanged";
  throw new Error(body.error || "the copy was not replaced");
}

/** Put back the copy a `keepPrevious` replace kept beside `path` (lib/helperAtBoot). */
export async function helperRestorePrevious(
  host: string,
  path: string,
): Promise<"restored" | "unchanged" | "not_found"> {
  const res = await fetch(`${getEngineUrl()}/api/ps5/helper/restore-previous`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addr: host, path }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error || `request failed (${res.status})`);
  if (body.ok && body.status === "unchanged") return "unchanged";
  if (body.ok) return "restored";
  if (body.error === "not_found") return "not_found";
  throw new Error(body.error || "the previous copy was not restored");
}

/** Store this app's helper in Payload Manager as `ps5upload.elf` (the engine stamps it like
 *  every stored copy). Without `confirmed`, an existing `ps5upload` folder is reported back
 *  first: storing into it removes that folder's other files. */
export async function helperStoreInPldmgr(
  host: string,
  localPath: string | null,
  confirmed: boolean,
): Promise<{ stored: true } | { stored: false; folder: string; fileExists: boolean }> {
  const res = await fetch(`${getEngineUrl()}/api/ps5/helper/store-in-pldmgr`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addr: host, local_path: localPath, confirmed }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    needs_confirm?: boolean;
    folder?: string;
    file_exists?: boolean;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error || `request failed (${res.status})`);
  if (body.ok) return { stored: true };
  if (body.needs_confirm)
    return { stored: false, folder: body.folder ?? "", fileExists: !!body.file_exists };
  throw new Error(body.error || "the helper was not stored");
}

/** Same as `bundledPayloadPath` but returns the file's size + mtime
 *  too so the UI can show a "you're about to send THIS build"
 *  indicator. mtime is seconds since Unix epoch; 0 means unknown. */
export interface BundledPayloadInfo {
  path: string;
  size: number;
  mtime: number;
}
export async function bundledPayloadInfo(): Promise<BundledPayloadInfo> {
  const resp = await invoke<{
    ok: boolean;
    path?: string;
    size?: number;
    mtime?: number;
    error?: string;
  }>("payload_bundled_path");
  if (!resp.ok || !resp.path) {
    throw new Error(resp.error ?? "payload_bundled_path failed");
  }
  return {
    path: resp.path,
    size: resp.size ?? 0,
    mtime: resp.mtime ?? 0,
  };
}

/**
 * Probe a TCP port on the PS5 with a short timeout. Used by the
 * Connection screen to light up the payload / engine status dots
 * without waiting for full HTTP round-trips.
 *
 * Response shape matches the legacy Electron `port_check` — the Rust
 * command returns `{ open: boolean, error?: string }`. This wrapper
 * collapses to just the boolean for callers that only care
 * "did it answer?". For diagnostic contexts that want the error
 * string, call `invoke("port_check", ...)` directly.
 */
export async function portCheck(ip: string, port: number): Promise<boolean> {
  return (await portProbe(ip, port)).open;
}

/**
 * Like `portCheck` but keeps the reason a probe failed.
 *
 * The Connection screen needs it: collapsing to a boolean turned every
 * failure into "Port 9021 is not open", which reads as "your PS5 isn't
 * jailbroken" even when the real cause was that the host name never
 * resolved. The Rust side now classifies the two separately (#272), so the
 * step-1 message can say which one happened.
 */
export async function portProbe(
  ip: string,
  port: number,
): Promise<{ open: boolean; error: string | null }> {
  // #1006: the loader is not connected to while a helper is being sent to it or is still
  // starting. It took (or is taking) that send, so it reads as open; `error` says it was not
  // looked at.
  if (loaderCheckHeld(ip, port)) return { open: true, error: LOADER_NOT_CHECKED };
  // #1265: on the desktop the loader port is checked through the engine too, never by the app
  // opening its own socket. The engine leaves a loader that just came up alone while the console
  // loads its own boot list (a check between two of its payloads stopped the rest), and writes
  // every connection it does make to its log. Its own socket is the fallback when the engine
  // does not answer.
  if (port === PS5_LOADER_PORT && isTauriEnv()) {
    try {
      const q = new URLSearchParams({ ip, port: String(port) });
      const res = await engineFetch(`${getEngineUrl()}/api/ps5/port-check?${q}`);
      if (res.ok) {
        const body = (await res.json()) as { open?: boolean; error?: string | null };
        return { open: !!body?.open, error: body?.error ?? null };
      }
      void discardBody(res);
    } catch {
      // The engine did not answer: the app's own check below.
    }
  }
  const resp = await invoke<{ open?: boolean; error?: string }>("port_check", {
    ip,
    port,
  });
  return { open: !!resp?.open, error: resp?.error ?? null };
}

// ─── Self-update ─────────────────────────────────────────────────────
//
// Wraps the Rust-side `update_check` / `update_download` commands in
// src-tauri/src/commands/updates.rs. Flow:
//
//   updateCheck()    → fetches latest.json, returns availability +
//                      release notes + platform-specific download URL
//   updateDownload() → streams the archive into the app's updates folder
//                      (or, when it is installed by hand, ~/Downloads,
//                      which then opens in the file manager)
//   updateInstall()  → installs it and restarts (commands/self_install.rs)

export interface UpdateCheck {
  available: boolean;
  current_version: string;
  latest_version: string;
  notes: string;
  /** ISO-8601 publish timestamp if present in the release manifest,
   *  else empty string. UI should render relative-time off this. */
  pub_date: string;
  /** Non-empty when a bundle exists for the caller's platform. The UI
   *  hides the Download button when this is empty (e.g., a release
   *  that shipped mac-only — linux users see the version bump in
   *  notes but can't install from inside the app). */
  download_url: string;
  /** Last-segment basename of `download_url`; used as the on-disk
   *  filename in ~/Downloads. Pre-split server-side to keep the
   *  renderer free of URL parsing. */
  download_filename: string;
  /** Lowercase hex SHA-256 the release publishes for `download_url`; empty for releases
   *  before 10.2 (and absent in a result cached by an older build). */
  sha256?: string;
  /** The place that answered: "github" or a mirror's id (`updateMirrors`). Absent in a result
   *  cached by an older build. */
  source?: string;
}

export interface UpdateDownload {
  /** Absolute path to the downloaded file on disk. */
  path: string;
  /** Total bytes written. Handy for "Downloaded N MB" status lines. */
  bytes: number;
  /** A packaged Linux install: the command that installs the download (#456). */
  install_command?: string;
  /** This copy can install the download and restart into it (`updateInstall`). */
  can_install?: boolean;
  /** That install asks for the user's password (a Linux .deb / .rpm through pkexec): never
   *  started on quit or by the automatic install. `install_command` is the fallback. */
  needs_password?: boolean;
  /** The file matched the release's published SHA-256 (false: the release published none). */
  verified?: boolean;
}

/** Ask GitHub for the latest-release manifest and compare to our
 *  current version. Returns `available:false` when we're current.
 *  Throws on network failure — the UI surfaces that as "Couldn't
 *  check for updates" with the error in a tooltip. */
export async function updateCheck(
  channel: "stable" | "prerelease" = "stable",
): Promise<UpdateCheck> {
  return invoke<UpdateCheck>("update_check", { channel, source: updateSource() });
}

/** The mirrors this app can update from besides GitHub ("Update from" in Settings). */
export async function updateMirrors(): Promise<string[]> {
  return invoke<string[]>("update_mirrors");
}

/** Stream the update archive into the app's updates folder (a download
 *  installed by hand: the Downloads folder, revealed in the file manager). Re-running with the same URL
 *  is idempotent: if the file is already on disk and matches, we skip the
 *  download and just re-open the folder, and a download that was cut off
 *  carries on where it stopped. With a
 *  `sha256`, the file must match it or the call rejects (and the file
 *  is deleted). Progress arrives on `UPDATE_DOWNLOAD_PROGRESS_EVENT`. */
export async function updateDownload(
  url: string,
  filename: string,
  sha256?: string,
): Promise<UpdateDownload> {
  return invoke<UpdateDownload>("update_download", {
    url,
    filename,
    sha256: sha256 || null,
    source: updateSource(),
  });
}

/** The event `updateDownload` reports on while it runs. */
export const UPDATE_DOWNLOAD_PROGRESS_EVENT = "update-download-progress";

/** How far an update download is, in bytes (`total` 0 until the server says). */
export interface UpdateDownloadProgress {
  /** Where the bytes come from now, as in `UpdateCheck.source`. */
  source?: string;
  received: number;
  total: number;
}

/** Stop the running `updateDownload`, which then rejects with `update_cancelled` (lib/shellError). */
export async function updateDownloadCancel(): Promise<boolean> {
  return invoke<boolean>("update_download_cancel");
}

/** Android: the update APK downloaded into the app's cache, checked. */
export interface ApkDownload {
  path: string;
  bytes: number;
  /** The SHA-256 from latest.json matched (false: the release has none). */
  verified: boolean;
}

/** Android: download the update APK into the app's cache (progress on the
 *  `update-apk-progress` event) for `PS5UploadUpdater.install`. */
export async function updateDownloadApk(
  url: string,
  filename: string,
  sha256?: string,
): Promise<ApkDownload> {
  return invoke<ApkDownload>("update_download_apk", {
    url,
    filename,
    sha256: sha256 || null,
    source: updateSource(),
  });
}

/** Install a downloaded update (`version`) and restart into it (desktop: Windows, macOS, a
 *  Linux AppImage or package). The app quits once the install has started and comes back as
 *  the new version; a rejection means nothing changed. */
export async function updateInstall(path: string, version?: string): Promise<void> {
  return invoke<void>("update_install", { path, version: version ?? null });
}

/** Arm (a downloaded update's path) or disarm (null) installing it when the app quits,
 *  without starting it again. Resolves whether it is armed: only an update this copy installs
 *  without a password can be. */
/** Quit so the app can be replaced by hand. Nothing stays armed to install on quit. */
export async function updateQuitForManualInstall(): Promise<void> {
  await invoke("update_quit_for_manual_install");
}

export async function updateInstallOnQuit(
  path: string | null,
  version?: string | null,
): Promise<boolean> {
  return invoke<boolean>("update_install_on_quit", { path, version: version ?? null });
}

/** What the last install came to, judged on this launch (commands/update_files.rs). */
export interface LastInstall {
  /** The version that was being installed. */
  version: string;
  /** That version (or a newer one) is running: it worked. */
  installed: boolean;
  /** Why it failed; empty when not known. */
  message: string;
  /** Not reported before: say so once. */
  new: boolean;
  /** The installer is still working (the app was opened again while an install from the last
   *  quit runs): nothing is judged yet. Wait for it with `updateWaitForInstall`. */
  pending?: boolean;
}

/** The last install's outcome (null when there was none). Also deletes what a finished
 *  install left in the app's updates folder. Once per launch. */
export async function updateLastInstall(): Promise<LastInstall | null> {
  return invoke<LastInstall | null>("update_last_install");
}

/** An install is still working (`LastInstall.pending`): wait for it, at most a few minutes.
 *  "relaunch": the app quits now and starts again as the new version. "report": it ended and
 *  this copy is unchanged; `updateLastInstall` now says what happened. "keep-running": it is
 *  still working; carry on and say nothing. */
export async function updateWaitForInstall(): Promise<"relaunch" | "report" | "keep-running"> {
  return invoke<"relaunch" | "report" | "keep-running">("update_wait_for_install");
}

/** Forget a failed install so that version may be installed by itself again ("Try again"). */
export async function updateForgetFailure(): Promise<void> {
  return invoke<void>("update_forget_failure");
}

/** Update downloads earlier versions left in the Downloads folder (our exact file names, this
 *  version or older). */
export async function updateOldDownloads(): Promise<{ count: number; bytes: number }> {
  return invoke<{ count: number; bytes: number }>("update_old_downloads");
}

/** Delete them; resolves how many were deleted. */
export async function updateRemoveOldDownloads(): Promise<number> {
  return invoke<number>("update_remove_old_downloads");
}

/** Whether this copy would install the release file `filename` by itself, without a password
 *  (the same plan as `UpdateDownload.can_install` / `needs_password`), asked before it is
 *  downloaded: only such an update is downloaded in the background for install on quit. */
export async function updateCanSelfInstall(filename: string): Promise<boolean> {
  return invoke<boolean>("update_can_self_install", { filename });
}

/** Open the updater's log (`update.log` in the app's updates folder) in the system's viewer.
 *  Resolves false when there is no log yet. */
export async function updateOpenLog(): Promise<boolean> {
  return invoke<boolean>("update_open_log");
}

/** Whether the console's loader on :9021 answers (`healthy`), took the connection and never
 *  answered (`stuck`), or isn't there (`absent`). Only for deciding whether to send: the engine
 *  also says `healthy` for a loader it left alone and did not ask (`probed: false`), so never show
 *  this to a person. See lib/elfldrGuard.ts. */
export async function elfldrHealth(host: string): Promise<"healthy" | "stuck" | "absent" | "not-a-ps5"> {
  const r = await invoke<{ health: "healthy" | "stuck" | "absent"; not_a_ps5?: boolean }>("ps5_elfldr_health", { host });
  // The address takes a connection on every port: a VPN's own server, say.
  if (r.not_a_ps5) return "not-a-ps5";
  return r.health;
}

/** Have the engine put its patched elfldr in place of the console's stock one, because the person
 *  chose it (needs the helper up). Never call it unasked (#903). */
export function elfldrEnsure(host: string): Promise<{
  action: "upgraded" | "current" | "skipped";
  health: "healthy" | "stuck" | "absent";
  reason: string | null;
  pid: number | null;
}> {
  return invoke("ps5_elfldr_ensure", { host, asked: true });
}

/** What a restart of the helper would stop on the console (payload helper_busy.h). */
export interface HelperBusy {
  uploads: number;
  install: boolean;
  extract: boolean;
  convert: boolean;
  dump: boolean;
  input: boolean;
  pads: number;
  /** Devices other than this one with a live session (not work: they reconnect by themselves). */
  otherDevices: number;
  /** Nothing a restart would stop. */
  idle: boolean;
}

/** STATUS_ACK's `busy` object, or null when there is none (an older helper) or it does not read. */
export function parseHelperBusy(v: unknown): HelperBusy | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const n = (k: string) => (typeof o[k] === "number" ? Math.max(0, o[k] as number) : 0);
  const b = (k: string) => o[k] === true || (typeof o[k] === "number" && (o[k] as number) > 0);
  const busy: Omit<HelperBusy, "idle"> = {
    uploads: n("uploads"),
    install: b("install"),
    extract: b("extract"),
    convert: b("convert"),
    dump: b("dump"),
    input: b("input"),
    pads: n("pads"),
    otherDevices: n("other_devices"),
  };
  const working =
    busy.uploads > 0 || busy.install || busy.extract || busy.convert || busy.dump || busy.input || busy.pads > 0;
  return { ...busy, idle: !working };
}

/** What a status check knew of the payload loader on a console whose helper does not run: `up`
 *  takes a helper now, `down` nothing does, `helper_starting` one was sent moments ago,
 *  `console_starting` the PS5 itself just started (the loader is left alone in both),
 *  `power_loss_screen` the PS5 is on but seems to wait on its "not turned off properly" screen. */
export type LoaderState = "up" | "down" | "helper_starting" | "console_starting" | "power_loss_screen";

function isLoaderState(v: unknown): v is LoaderState {
  return (
    v === "up" || v === "down" || v === "helper_starting" || v === "console_starting" || v === "power_loss_screen"
  );
}

/**
 * Check whether the PS5 runtime (AVA1, :9120) is currently serving. Returns a
 * lightly-parsed shape — the full command's return covers more details
 * but these are the fields the status UI actually renders.
 *
 * When `reachable` is true, `payloadVersion` and `ps5Kernel` come from
 * the STATUS_ACK body (payload fills both fields). They're null when
 * unreachable or when a build predating the `ps5_kernel` field is
 * running — UI shows "—" in that case.
 */
export async function payloadCheck(ip: string): Promise<{
  reachable: boolean;
  loaded: boolean;
  payloadVersion: string | null;
  ps5Kernel: string | null;
  /** Whether the payload's process-wide ucred elevation succeeded.
   *  True = kernel R/W primitive available; the privileged BGFT
   *  Int-family symbols (and pkg install) will work. False (or
   *  null) = the loader didn't grant kernel R/W; install will fail
   *  even with the right symbols resolved. Surfaced on the
   *  Connection screen so the user sees the prerequisite state. */
  ucredElevated: boolean | null;
  /** How the PREVIOUS payload instance ended, straight from STATUS_ACK:
   *  "clean" | "killed_externally" | "wedged" | "stale" | "replaced". null on payloads
   *  older than this field, which is indistinguishable from "unknown". */
  priorInstance: string | null;
  /** Whether the ENGINE answered at all — a different question from
   *  `reachable`, which is about the console. Every console verdict comes
   *  from the engine, so when this is false the console's state is simply
   *  UNKNOWN: the caller must not record it as "down". Treating an engine
   *  outage as a console outage is what armed the auto-redeploy loop that
   *  hammered both consoles until they stopped answering (2026-09-14).
   *  Defaults to true when absent so an older engine degrades to the old
   *  interpretation rather than claiming a console outage it can't see. */
  engineReachable: boolean;
  /** The ONE status verdict (connected / needs_pairing / down),
   *  classified from the same reply. See lib/consoleSession.ts. */
  session: SessionState;
  /** Raw error string from the engine when reachable=false. Lets the
   *  Connection screen's wait-for-boot banner surface what actually
   *  went wrong (TCP connect refused, STATUS_ACK timeout, etc.)
   *  instead of just "didn't come up". null when reachable. */
  error: string | null;
  /** The engine's token for why the probe failed (`console_rest_mode`, `ava1_unreachable`,
   *  `helper_not_ava1`, `not_paired`, ...), from the status 502 body. Absent when reachable
   *  or from an engine too old to send it. */
  reason?: string;
  /** What DDP said about the console's power when the engine asked it: `rest` (DDP 620),
   *  `unreachable` (no DDP reply and no TCP answer), `awake` (DDP 200). Absent when the
   *  engine did not ask. */
  power?: "awake" | "rest" | "unreachable";
  /** What the same check knew of the console's payload loader. Absent when it says nothing about
   *  it (asleep, silent, a helper that answered) or from an engine too old to say. */
  loader?: LoaderState;
  /** A helper answered but is too old for this app (the engine's `helper_too_old`, sent with
   *  `reason` still `helper_not_ava1`). Absent when not, or from an engine too old to say. */
  helperTooOld?: boolean;
  /** A helper answered the engine in some way (the handshake got a reply, it wants pairing, it is
   *  too old or too new, or it is only slow): one is running, and nothing replaces it unasked
   *  (12.6.15). Absent when not, or from an engine too old to say. */
  helperAlive?: boolean;
  /** Which run of the helper answered (STATUS_ACK `instance_id`): a new helper is a new id, a
   *  same-version replace included. null when not reachable. Compared for change only. */
  instanceId: number | null;
  /** When that helper started (unix seconds, the console's clock). */
  startedAtUnix: number | null;
  /** What a restart would stop on the console (STATUS_ACK `busy`, 12.6.15): null for an older
   *  helper, which cannot say. */
  busy: HelperBusy | null;
}> {
  const resp = await invoke<{
    reachable?: boolean;
    loaded?: boolean;
    engine?: boolean;
    error?: string;
    reason?: string;
    power?: string;
    loader?: string;
    helper_too_old?: boolean;
    helper_alive?: boolean;
    status?: {
      version?: string;
      ps5_kernel?: string;
      ucred_elevated?: boolean;
      prior_instance?: string;
      instance_id?: number;
      started_at_unix?: number;
      busy?: unknown;
    };
  }>("payload_check", { ip });
  const error = resp?.reachable ? null : (resp?.error ?? null);
  const reason =
    !resp?.reachable && typeof resp?.reason === "string" ? resp.reason : undefined;
  const power =
    !resp?.reachable &&
    (resp?.power === "awake" || resp?.power === "rest" || resp?.power === "unreachable")
      ? resp.power
      : undefined;
  const loader = !resp?.reachable && isLoaderState(resp?.loader) ? resp.loader : undefined;
  const helperTooOld = !resp?.reachable && resp?.helper_too_old === true;
  const helperAlive = !resp?.reachable && resp?.helper_alive === true;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    ...(reason !== undefined ? { reason } : {}),
    ...(power !== undefined ? { power } : {}),
    ...(loader !== undefined ? { loader } : {}),
    ...(helperTooOld ? { helperTooOld } : {}),
    ...(helperAlive ? { helperAlive } : {}),
    instanceId: resp?.reachable ? num(resp?.status?.instance_id) : null,
    startedAtUnix: resp?.reachable ? num(resp?.status?.started_at_unix) : null,
    busy: resp?.reachable ? parseHelperBusy(resp?.status?.busy) : null,
    reachable: !!resp?.reachable,
    loaded: !!resp?.loaded,
    engineReachable: resp?.engine !== false,
    session: classifySession({ reachable: !!resp?.reachable, error }),
    payloadVersion: resp?.status?.version ?? null,
    ps5Kernel: resp?.status?.ps5_kernel ?? null,
    ucredElevated:
      typeof resp?.status?.ucred_elevated === "boolean"
        ? resp.status.ucred_elevated
        : null,
    priorInstance:
      typeof resp?.status?.prior_instance === "string"
        ? resp.status.prior_instance
        : null,
    error,
  };
}

// ── Remote Play ───────────────────────────────────────────────────────
export interface RemotePlayStatus {
  state: string;
  pin: string;
  account_id: string;
  seconds_left: number;
  /** Diagnostic from the payload when state is "failed" or "timeout"
   *  (e.g. "sceRemoteplayInitialize failed: 0x8094xxxx"). Empty when the
   *  request succeeded. */
  err?: string;
}

export async function remoteplayRequest(
  manualAccountId?: string,
  addr?: string,
): Promise<{ ok: boolean }> {
  const resp = await invoke<{ ok: boolean }>("remoteplay_request", {
    req: { addr: addr ?? null, manual_account_id: manualAccountId ?? null },
  });
  return assertOk(resp, "Request remote play");
}

export async function remoteplayStatus(
  addr?: string,
): Promise<RemotePlayStatus> {
  return invoke("remoteplay_status", { addr: addr ?? null });
}

/** Everything that decides whether Remote Play can work, read-only.
 *
 * The payload sends 0/1 integers rather than JSON booleans, so these are
 * numbers. `registryErr` non-zero means the registry could not be READ —
 * which is very different from a setting being off, and makes every other
 * field here meaningless. */
export interface RemotePlayReadiness {
  fw_magic: number;
  has_per_user: number;
  /** The user in the foreground, or -1 when nobody is. */
  foreground_uid: number;
  /** The user whose account pairing will use — not always the foreground one. */
  account_uid: number;
  /** How account_uid was chosen: "foreground" | "login-list" | "none". */
  account_via: string;
  user_slot: number;
  account_id_b64: string;
  account_id_raw: number;
  account_type: string;
  service_enabled: number;
  user_enabled: number;
  symbols_ok: number;
  registry_err: number;
  /** What the console answered when asked for the foreground user (0 = answered). An older
   *  helper sends none of these four. */
  fg_rc?: number;
  /** What the console answered when asked for the signed-in users (0 = answered). */
  login_rc?: number;
  /** Users signed in, with an account ID or not; -1 when the list could not be read. */
  login_count?: number;
  /** The registry slot of the signed-in user, account ID or not; -1 when there is none. */
  signed_in_slot?: number;
  /** When the console booted, seconds on its own clock; 0 when unread. Compared for change
   *  only: the offline sign-in takes effect after a restart (#971). A newer helper sends it. */
  boot_time_sec?: number;
  /** Every user the console's registry knows, raw (no names, no account IDs). A newer helper
   *  sends it. */
  slots?: ReadinessSlot[];
}

/** One user in the console's registry as the helper read it; an int it could not read is -1. */
export interface ReadinessSlot {
  /** Registry slot, 1 to 16. */
  slot: number;
  uid: number;
  /** An account ID is set (0 or 1). */
  acct: number;
  /** The account type reads "np" (0 or 1). */
  np: number;
  /** login_flag. */
  lf: number;
  /** user_status. */
  us: number;
  /** NP_sub_account, which the offline sign-in sets. */
  sf: number;
  /** An online ID is set (0 or 1). */
  oid: number;
  /** A short tag of the user's account ID (lib/rpUsers.ts accountTag), when one is set: which
   *  Remote Play pairing belongs to a user still on the console (#1009). Absent from an older
   *  helper. */
  ah?: string;
}

/** ── Console health check ──────────────────────────────────────────
 *
 *  Mirrors `ps5upload-core::health`. `status` is deliberately four-way:
 *  `skip` means "not measurable here", which is common on retail
 *  firmware and must not be shown as a failure. */
export type HealthStatus = "pass" | "warn" | "fail" | "skip";

export type HealthCategory =
  | "connectivity"
  | "network"
  | "runtime"
  | "storage"
  | "system"
  | "remoteplay"
  | "hygiene";

/** Repairs the engine can perform. Closed set -- the UI names one. */
export type HealthFixAction =
  "create_tool_dirs" | "clean_junk" | "enable_remote_play" | "sync_clock";

export interface HealthCheck {
  id: string;
  title: string;
  category: HealthCategory;
  status: HealthStatus;
  detail: string;
  remedy: string;
  fix?: HealthFixAction;
  /** Which sentence `detail` is, with its values: see screens/Health/checkText. Absent from an
   *  older engine, and from a check that has only its English. */
  detail_id?: string;
  values?: Record<string, string>;
  /** Which sentence `remedy` is. */
  remedy_id?: string;
}

export interface HealthReport {
  addr: string;
  duration_ms: number;
  checks: HealthCheck[];
  summary: { pass: number; warn: number; fail: number; skip: number };
}

export interface HealthJunkFile {
  path: string;
  size: number;
}

export interface HealthFixOutcome {
  action: HealthFixAction;
  ok: boolean;
  changed: string[];
  error?: string | null;
}

export async function healthScan(addr?: string): Promise<HealthReport> {
  return invoke("health_scan", { addr: addr ?? null });
}

/** Exactly what `clean_junk` would delete, so the user can see it
 *  before anything is removed. */
export async function healthJunk(
  addr?: string,
): Promise<{ files: HealthJunkFile[]; total_bytes: number }> {
  return invoke("health_junk", { addr: addr ?? null });
}

/** Apply one repair.
 *
 *  Guarded: this is an action behind a button, so a refusal must not
 *  read as success. The `detail` hook keeps the partial-progress list
 *  in the message -- "deleted 3 files, then failed" is far more useful
 *  than a bare failure, and a repair that got halfway is not a no-op. */
export async function healthFix(
  action: HealthFixAction,
  addr?: string,
  /** For `clean_junk`: the files the user was shown. Nothing else is deleted. */
  paths?: string[],
): Promise<HealthFixOutcome> {
  const resp: HealthFixOutcome = await invoke("health_fix", {
    addr: addr ?? null,
    action,
    paths: paths ?? null,
  });
  return assertOk(resp, `Repair (${action})`, (r) =>
    r.changed.length ? `Completed first: ${r.changed.join("; ")}` : undefined,
  );
}

export async function remoteplayReadiness(
  addr?: string,
): Promise<RemotePlayReadiness> {
  return invoke("remoteplay_readiness", { addr: addr ?? null });
}

/** Enable the system service or this user's permission (FW 10.00+).
 *  Answers with the re-read readiness snapshot, so callers never have to
 *  assume the write took. */
export async function remoteplayEnable(
  scope: "service" | "user",
  addr?: string,
): Promise<RemotePlayReadiness> {
  return invoke("remoteplay_enable", { addr: addr ?? null, scope });
}

export async function remoteplayCancel(
  addr?: string,
): Promise<{ ok: boolean }> {
  const resp = await invoke<{ ok: boolean }>("remoteplay_cancel", {
    addr: addr ?? null,
  });
  return assertOk(resp, "Cancel remote play");
}

// ── Notifications ─────────────────────────────────────────────────────
export interface Notification {
  seq: number;
  ts: number;
  msg: string;
  level: string;
  read: boolean;
}

export interface NotificationList {
  notifications: Notification[];
}

export async function notifList(
  sinceSeq = 0,
  addr?: string,
): Promise<NotificationList> {
  return invoke("notif_list", {
    req: { addr: addr ?? null, since_seq: sinceSeq },
  });
}

/** ── Opening a game image on this computer ────────────────────────
 *
 *  Attaches a raw exFAT image so the OS mounts it, and the user edits
 *  its files with their normal tools. We never implement exFAT or write
 *  to the image ourselves — the OS driver does every write. */
export interface AttachedImage {
  image: string;
  device: string;
  /** Empty when the image attached but nothing was mounted — a real
   *  state (unformatted or unsupported image), not a failure. */
  mount_point: string;
}

export interface LocalImageStatus {
  attached: AttachedImage[];
  supported: boolean;
  unsupported_reason?: string | null;
}

export async function localImageAttach(path: string): Promise<AttachedImage> {
  return invoke("local_image_attach", { path });
}

export async function localImageDetach(device: string): Promise<void> {
  await invoke("local_image_detach", { device });
}

export async function localImageStatus(): Promise<LocalImageStatus> {
  return invoke("local_image_status");
}

/** ── Looking inside a game image on this computer (#479) ──────────────
 *
 *  Every image kind ps5upload reads (.exfat, .ffpkg, .ffpfs, .ffpfsc and a
 *  debug-key .pkg) is listed by the engine's own readers, one folder at a
 *  time, on every OS and in the browser build. Nothing is mounted. */
export interface ImageBrowseEntry {
  name: string;
  is_dir: boolean;
  /** A file's size; a folder's is the sum of every file under it. */
  size: number;
  /** Files under a folder (1 for a file). */
  files: number;
}

export interface ImageBrowseListing {
  /** The filesystem inside (a .ffpfsc's inner one). */
  filesystem: "exfat" | "ufs2" | "pfs" | "pkg";
  /** A .ffpfsc: the image is in a compressed container. */
  compressed: boolean;
  /** An edited copy can be written (every kind but a package). */
  editable: boolean;
  /** Changes can also be applied to the image itself (uncompressed exFAT, UFS2, PFS). */
  in_place?: boolean;
  /** The folder listed, "" at the root. */
  dir: string;
  entries: ImageBrowseEntry[];
  total_files: number;
  total_bytes: number;
  label: string;
}

export async function imageBrowse(
  path: string,
  dir = "",
): Promise<ImageBrowseListing> {
  return invoke("image_browse", { path, dir });
}

export interface ActivityResetResult {
  ok: boolean;
  removed: number;
  error?: string | null;
}

/** Discard recorded play time on the console.
 *
 *  This is ps5upload's own tracking, not the console's own play-time
 *  records, which are not writable -- so it resets exactly what the
 *  Game Activity screen shows and nothing else. Guarded: an action. */
export async function activityReset(
  addr?: string,
): Promise<ActivityResetResult> {
  const resp: ActivityResetResult = await invoke("activity_reset", {
    addr: addr ?? null,
  });
  return assertOk(resp, "Reset play time");
}

export interface NotifClearResult {
  ok: boolean;
  removed: number;
  error?: string | null;
}

/** Empty the console-side notification list.
 *
 *  These entries are messages ps5upload itself put on the console's
 *  screen and keeps in its own ring buffer -- Sony's own notification
 *  panel is not readable -- so this really does clear everything the
 *  screen can show. Guarded: it is an action behind a button. */
export async function notifClear(addr?: string): Promise<NotifClearResult> {
  const resp: NotifClearResult = await invoke("notif_clear", {
    addr: addr ?? null,
  });
  return assertOk(resp, "Clear notifications");
}

// ── Cheat engine ─────────────────────────────────────────────────────
export interface CheatTitle {
  title_id: string;
  name: string;
  /** Game version the downloaded cheat targets, parsed from its filename
   *  (e.g. "01.08"). Empty when the filename carries no version. */
  version?: string;
  /** Formats on the console for this title: "json" | "shn" | "mc4" | "xml". */
  formats?: string[];
  /** How many of its cheats are switched on. */
  enabled?: number;
  running: boolean;
}

export interface CheatsListResponse {
  titles: CheatTitle[];
  game_running: boolean;
  game_title_id: string;
}

export interface CheatMod {
  index: number;
  name: string;
  desc: string;
  type: string;
  on: boolean;
  /** "xml" for an XML game patch entry (PS-Game-Patch format). */
  format?: string;
  /** An XML game patch made for another game version than the installed one; the console
   *  refuses to turn it on. */
  other_version?: boolean;
  /** Its cheat file says `"_version_lock": true` and is made for another game version than the
   *  installed one (#1175): nothing of it is applied, and the console refuses to switch it on. */
  version_locked?: boolean;
  /** With version_locked: the version the file is made for, and the game's ("" when unknown). */
  made_for?: string;
  game_version?: string;
  /** What happened to this switched-on cheat in the running game (#627): applied, waiting for
   *  the game to load, failed (see applied_reason) or changed by the game (left alone). Absent
   *  when the cheat is off, the game is not running, or the helper is older than 10.7.2. */
  applied?: "applied" | "waiting" | "failed" | "changed";
  applied_reason?: string;
  /** For "applied" by the helper on its own: ms after the game started. Absent when the start
   *  was not seen, when it was switched on by hand, or the helper is older than 10.7.6. */
  applied_after_ms?: number;
  /** It landed late (over ~3 s after the start, or the start was not seen): a patch the game
   *  reads only at start may have missed it (#627). */
  applied_late?: boolean;
}

export interface CheatsGetResponse {
  mods: CheatMod[];
  /** Absent from a helper that can't remove one file. */
  files?: CheatFileInfo[];
  error?: string;
}

export interface CheatsToggleResponse {
  ok: boolean;
  err?: string;
}

export interface CheatsStatusResponse {
  enabled: boolean;
  patches_last: number;
  patches_total: number;
  game_running: boolean;
  game_title_id: string;
  game_pid: number;
  /** The helper paused the running game's cheats: it closed right after they were applied (#550). */
  held?: boolean;
  /** Cheats that change a game's program code are allowed on this PS5 (#1389). Only there from
   *  firmware 14.00 on, with a helper that has the setting; without it no switch is shown. */
  code_cheats?: boolean;
}

export async function cheatsList(addr?: string): Promise<CheatsListResponse> {
  return invoke("cheats_list", { req: { addr: addr ?? null } });
}

export async function cheatsGet(
  titleId: string,
  addr?: string,
): Promise<CheatsGetResponse> {
  return withoutNoCheatsError(
    await invoke<CheatsGetResponse>("cheats_get", {
      req: { addr: addr ?? null, title_id: titleId },
    }),
  );
}

/** The helper answers "no cheat files found" for a title that has none: that is an empty list,
 *  not a failure to show in red. */
export function withoutNoCheatsError(r: CheatsGetResponse): CheatsGetResponse {
  if (r.error && /^no cheat files found\b/i.test(r.error) && r.mods.length === 0) {
    const { error: _none, ...rest } = r;
    return rest;
  }
  return r;
}

/** ok-checked-by-caller: Cheats screen reflects the toggle's real state. */
export async function cheatsToggle(
  titleId: string,
  index: number,
  on: boolean,
  addr?: string,
): Promise<CheatsToggleResponse> {
  return invoke("cheats_toggle", {
    req: { addr: addr ?? null, title_id: titleId, index, on },
  });
}

export async function cheatsDelete(
  titleId: string,
  addr?: string,
): Promise<{ ok: boolean }> {
  const resp = await invoke<{ ok: boolean; error?: string | null }>("cheats_delete", {
    req: { addr: addr ?? null, title_id: titleId },
  });
  return assertOk(resp, "Remove cheats");
}

/** Remove one cheat file, by its name in `CheatsGetResponse.files`. `err` says why nothing was
 *  removed ("cheats_on": its cheats are on in the running game). */
export async function cheatsDeleteFile(
  titleId: string,
  file: string,
  addr?: string,
): Promise<{ ok: boolean; err?: string }> {
  return invoke("cheats_delete_file", {
    req: { addr: addr ?? null, title_id: titleId, file },
  });
}

export async function cheatsReload(addr?: string): Promise<{ ok: boolean }> {
  const resp = await invoke<{ ok: boolean }>("cheats_reload", {
    req: { addr: addr ?? null },
  });
  return assertOk(resp, "Reload cheats");
}

export async function cheatsStatus(
  addr?: string,
): Promise<CheatsStatusResponse> {
  return invoke("cheats_status", { req: { addr: addr ?? null } });
}

export async function cheatsEngineSet(
  enabled: boolean,
  addr?: string,
): Promise<{ ok: boolean; enabled: boolean }> {
  const resp = await invoke<{ ok: boolean; enabled: boolean; error?: string | null }>(
    "cheats_engine_set",
    { req: { addr: addr ?? null, enabled } },
  );
  return assertOk(resp, "Turn cheats on or off");
}

/** Allow cheats that change a game's program code, or refuse them again; the PS5 keeps it. Only
 *  where `cheatsStatus` has `code_cheats`. */
export async function cheatsCodeSet(allow: boolean, addr?: string): Promise<{ ok: boolean }> {
  const resp = await invoke<{ ok: boolean; error?: string | null }>("cheats_engine_set", {
    req: { addr: addr ?? null, code_cheats: allow },
  });
  return assertOk(resp, "Allow cheats that change program code");
}

/** A few fields of one title's appinfo.db row: its version, size, content
 *  id and install / last-opened times. Keys are appinfo.db column names;
 *  absent ones are simply missing from the result. */
export interface AppInfoDetails {
  /** CONTENT_VERSION (PS5, `01.000.016`), else the higher of VERSION and
   *  APP_VER (PS4, `01.32`: an update raises VERSION) — the same form the
   *  cheat files name their target version in. */
  version: string | null;
  sizeBytes: number | null;
  contentId: string | null;
  installedAt: string | null;
  lastOpenedAt: string | null;
}

export async function appInfoDetails(
  transferAddr: string,
  titleId: string,
): Promise<AppInfoDetails | null> {
  try {
    const resp = await invoke<{
      ok?: boolean;
      error?: string | null;
      rows?: Array<{ key?: string; val?: string }>;
    }>("ps5_appinfo_query", {
      addr: toMgmtAddr(transferAddr),
      // Tauri maps camelCase to the command's snake_case `title_id`.
      titleId,
      keys: `${APPINFO_VERSION_KEYS},#_size,#_install_time,#_last_access_time,CONTENT_ID`,
    });
    // A refusal throws here and lands in the catch below: no details.
    const res = assertOk(resp, "Read game details");
    const v = new Map((res.rows ?? []).map((r) => [r.key ?? "", (r.val ?? "").trim()]));
    const get = (k: string) => v.get(k) || null;
    const size = Number(get("#_size"));
    return {
      version: installedAppVersion(get),
      sizeBytes: Number.isFinite(size) && size > 0 ? size : null,
      contentId: get("CONTENT_ID"),
      installedAt: get("#_install_time"),
      lastOpenedAt: get("#_last_access_time"),
    };
  } catch {
    // Details are a nicety: a console that can't answer just shows fewer.
    return null;
  }
}

// ── Community cheat repos ───────────────────────────────────────────
export interface CheatRepo {
  id: string;
  name: string;
  raw_base: string;
  index_files: string[];
}

export interface CheatRepoEntry {
  filename: string;
  game_title: string;
  format: string;
  /** Which repo this entry came from. The engine has always returned
   *  it; the type omitted it, so the download call hardcoded "etahen"
   *  and could not fetch anything found only in another repo. */
  repo_id: string;
  /** Title id parsed from the filename (`CUSA09193_01.05_2.json` →
   *  `CUSA09193`). Empty when the name breaks the convention. */
  title_id?: string;
  /** Game version the cheat was authored against (`01.05`). Cheats are
   *  version-specific, so this is the difference between "a cheat for this
   *  game" and "a cheat that will work". */
  game_version?: string;
}

export interface CheatRepoSearchResponse {
  entries: CheatRepoEntry[];
  error?: string;
}

export interface CheatDownloadResponse {
  ok: boolean;
  path?: string;
  size?: number;
  error?: string;
}

export async function cheatsReposList(): Promise<CheatRepo[]> {
  return invoke("cheats_repos_list", {});
}

/** `retry`: the user asked for this search, so a site the engine could not reach a moment ago is
 *  asked again now. */
export async function cheatsReposSearch(
  query: string,
  retry = false,
): Promise<CheatRepoSearchResponse> {
  return invoke("cheats_repos_search", { req: { query, ...(retry ? { retry } : {}) } });
}

/** ok-checked-by-caller: Cheats screen shows per-repo outcome. */
export async function cheatsReposDownload(
  repoId: string,
  filename: string,
  titleId: string,
  addr?: string,
): Promise<CheatDownloadResponse> {
  return invoke("cheats_repos_download", {
    req: { addr: addr ?? null, repo_id: repoId, filename, title_id: titleId },
  });
}

// ── Activity tracker ─────────────────────────────────────────────────
export interface ActivityEntry {
  title_id: string;
  launches: number;
  total_seconds: number;
  last_launch_ts: number;
  last_seen_ts: number;
  session_active: boolean;
  /** Joined from app.db by the payload; absent once a game is deleted. */
  name?: string;
}

export interface ActivityGetResponse {
  titles: ActivityEntry[];
  current_title: string;
}

export async function activityGet(addr?: string): Promise<ActivityGetResponse> {
  return invoke("activity_get", { req: { addr: addr ?? null } });
}

// ── SDK Changer ──────────────────────────────────────────────────────
export interface SdkTitle {
  title_id: string;
  name: string;
  sdk_version: string;
  fw_required: string;
  patchable?: boolean;
  source?: string;
}

export interface SdkScanResponse {
  titles: SdkTitle[];
  /** The console has more games than fit its reply; the list stops early. */
  truncated?: boolean;
  overlay?: {
    state: "idle" | "watching" | "mounted" | "blocked" | "error";
    title_id?: string;
    error?: string;
  };
  error?: string;
}

export interface SdkPatchResponse {
  ok: boolean;
  title_id?: string;
  target_sdk?: string;
  detail?: string;
  error?: string;
}

export async function sdkScan(addr?: string): Promise<SdkScanResponse> {
  return invoke("sdk_scan", { req: { addr: addr ?? null } });
}

/** ok-checked-by-caller: SdkChanger renders ok/error into its result card. */
export async function sdkPatch(
  titleId: string,
  targetSdk: string,
  addr?: string,
  /** BestPig's libc.prx symbol swap. Off by default and deliberately not
   *  implicit: it is documented as helping SOME titles, and on hardware
   *  applying it to a title that did not need it crashed the game after five
   *  modules where it otherwise loaded seventy and ran. */
  patchLibc = false,
): Promise<SdkPatchResponse> {
  return invoke("sdk_patch", {
    req: {
      addr: addr ?? null,
      title_id: titleId,
      target_sdk: targetSdk,
      patch_libc: patchLibc,
    },
  });
}

export interface SdkRestoreResponse {
  ok: boolean;
  title_id?: string;
  restored?: number;
  error?: string;
}

/** ok-checked-by-caller: SdkChanger renders ok/error into its result card. */
export async function sdkRestore(
  titleId: string,
  addr?: string,
): Promise<SdkRestoreResponse> {
  return invoke("sdk_restore", {
    req: { addr: addr ?? null, title_id: titleId },
  });
}

// ── FW Spoof detection ───────────────────────────────────────────────
export interface FwSpoofStatusResponse {
  system_sw_version: string;
  system_sw_raw: string;
  kernel_release: string;
  kernel_fw_version: string;
  kernel_version?: string;
  spoofed: boolean;
}

export async function fwSpoofStatus(
  addr?: string,
): Promise<FwSpoofStatusResponse> {
  return invoke("fw_spoof_status", { req: { addr: addr ?? null } });
}

// ─── Unified install (spec 2) ────────────────────────────────────────────
// One endpoint owns an install end to end (resolve → deliver → install →
// verify → record). The client makes one call and polls one status.

/** The install source: exactly one variant. */
export type InstallSource =
  | { console_path: string }
  | { host_file: string }
  | { remote: { connection: string; path: string } }
  | { url: string }
  /** A package on another PS5 (#1439): the engine reads it there and serves it to `ps5_addr`. */
  | { other_console: { console: string; path: string } };

export interface InstallRequestBody {
  ps5_addr: string;
  source: InstallSource;
  content_id?: string;
  title_id?: string | null;
  package_app_ver?: string | null;
  category?: string | null;
  /** This window's lease client (its mesh client id, which owns its "install" turn lock on the
   *  console): the engine holds the install's lease as the same client, so the console doesn't
   *  refuse this install as busy because of the window's own turn (#1080). */
  lease_client?: string;
  options?: {
    delete_source_copy_after?: boolean;
    allow_destructive_reinstall?: boolean;
    /** Skip the console-local attempt and serve the package through Stream (console_path only). */
    force_stream?: boolean;
    /** Let the engine use its last resort for a console that cannot reach it: install the
     *  console's copy by plain file path (a base game that is not installed, nothing else). */
    console_path_fallback?: boolean;
    /** A link: the engine downloads and serves it instead of handing the PS5 the link. */
    proxy_link?: boolean;
    /** A link the engine fetches: skip its certificate check. */
    insecure_tls?: boolean;
  };
}

/** What the engine found about the link to the console on Windows (see engine win_net.rs). */
export interface NetDiag {
  adapter: string;
  local_ip: string;
  category: "public" | "private" | "domain" | "unknown";
  firewall_enabled?: boolean | null;
  allowed_by_rule?: boolean | null;
  /** A Block rule for the engine, which wins over any Allow rule: adding one changes nothing. */
  blocked_by_rule?: boolean | null;
}

/** Open Windows Settings at the network page for `adapter`. Nothing is changed by this call. */
export async function hostNetOpenSettings(adapter: string): Promise<void> {
  await invoke("host_net_open_settings", { adapter });
}

/** Add an inbound firewall rule for ps5upload on `profile` through an elevated `netsh`. Windows
 *  shows its own consent prompt. Call it only after the person confirmed; the engine refuses an
 *  unconfirmed request. */
export async function hostNetAllowFirewall(profile: "public" | "private"): Promise<void> {
  await invoke("host_net_allow_firewall", { profile, confirm: true });
}

/** Where a stream install stopped part way (the engine's `install::status::Stopped`). */
interface InstallStopped {
  covered: number;
  total: number;
  rereading: boolean;
  same_as_before: boolean;
}

export interface InstallStatus {
  job: string;
  ps5_addr: string;
  content_id: string;
  title_id: string | null;
  phase: "resolve" | "deliver" | "install" | "verify" | "done" | "failed";
  route: "loopback" | "stream" | "path" | null;
  /** `unverified`: Sony accepted it and nothing failed, but the engine cannot say it finished
   *  (the console fetches a bare link by itself; an update's version had not moved when the wait
   *  ended). The package is kept. */
  verdict: "installed" | "may_not_launch" | "failed" | "unverified" | null;
  code: number;
  hint: string | null;
  reason: string | null;
  metrics: {
    total_bytes: number;
    served_bytes: number;
    throughput_mbps: number;
    /** While a package streams from this computer: the last half minute's speed, and whether reading
     *  it there took most of the time. Absent from an older engine. */
    lately?: { bytes_per_sec: number; reading: boolean };
    phase_ms: Record<string, number>;
    retries: number;
    sony_rc: number;
  };
  app_ver_before: string | null;
  app_ver_after: string | null;
  patch_verdict: string | null;
  shortened: boolean;
  /** The PS5 refused a package from its own storage and the engine can safely send it through
   *  Stream: offer "Retry with Stream". Absent from an older engine. */
  retry_with_stream?: boolean;
  /** With `reason: "destructive_guard"`: what the install would replace: "game", "update", or
   *  "unknown" when the PS5 could not say whether the game is installed. */
  replaces?: string | null;
  /** What the engine took the package to be (`PS4DP`, `PS5GD`…). */
  package_type?: string | null;
  /** With `reason: "busy"` from the console's lease table: who holds the install (device,
   *  surface, what they do), for the app to name them. Absent from an older engine or helper. */
  held_by?: LeaseHit | null;
  /** Windows only: the local adapter facing the console and what Windows says about it, set
   *  when the console could not reach this computer. Absent elsewhere and from an older engine. */
  net_diag?: NetDiag | null;
  /** With `reason: "stream_unreachable"` from the engine's reach check or its no-request
   *  watchdog: where the PS5 was sent and how its connect ended (lib/streamReach words it).
   *  Absent from an older engine. */
  reach?: ReachFail | null;
  /** On a running job: what it waits for before the PS5 has moved a byte. */
  waiting?: InstallWaiting | null;
  /** With `reason: "stalled"` once the PS5 had more than the header (#1060): where it stopped,
   *  whether it went on asking only for parts it already had, and whether an earlier try of the
   *  same package stopped at the same place. Absent from an older engine. */
  stopped?: InstallStopped | null;
  /** `"nexhen"`: our installer did not start, and the package, already on the PS5 or a link,
   *  went through nexHEN's package installer. Absent otherwise. */
  via?: "nexhen" | null;
  /** The package's own envelope says Sony signed it (#1325). Absent when it isn't, or can't be told. */
  official?: boolean;
  started_at: number;
  updated_at: number;
}

/** Start an install; returns the job id, or `error: "busy"` when the console already has one
 *  running. The engine refuses that with a 409 (an engine before 11.1 with a 200), which both
 *  transports turn into a thrown message ending in the body's `error`.
 *  ok-checked-by-caller: pkgLibrary words "busy" and a refusal itself. */
export async function pkgInstall(
  req: InstallRequestBody,
): Promise<{ ok: boolean; job?: string; error?: string }> {
  try {
    return (await invoke("pkg_install", { req })) as {
      ok: boolean;
      job?: string;
      error?: string;
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/(^|: )busy$/.test(message.trim())) return { ok: false, error: "busy" };
    throw e;
  }
}

/** Stop a running install job; the engine ends it as `cancelled` at once. */
export async function pkgInstallStop(job: string): Promise<void> {
  await invoke("pkg_install_stop", { job });
}

/** Poll a unified install job by id. */
export async function pkgInstallStatus(job: string): Promise<InstallStatus> {
  return invoke("pkg_install_status_v2", { job }) as Promise<InstallStatus>;
}
