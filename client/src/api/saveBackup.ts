// Automatic save backups, run by the engine (engine/crates/ps5upload-engine/src/save_backup.rs).

import { getEngineUrl } from "../state/engine";
import { ENGINE_LONG_TIMEOUT_MS, engineFetch, type EngineFetchInit } from "../lib/engineFetch";

export interface SaveBackupSettings {
  enabled: boolean;
  /** A folder the engine can write. */
  dir: string;
  keep: number;
  /** Minutes from the end of one automatic pass to the next, 5 to 1440. An engine before
   *  12.5.1 leaves it out (it backs up every 10 minutes). */
  interval_minutes?: number;
  /** Consoles to back up (bare IPs). */
  hosts: string[];
  /** Consoles the person left out of the automatic backups (#1047): sending the console list
   *  again never puts one back. An engine before 13.0.17 leaves it out (it backs up every
   *  console it is given). */
  skipped_hosts?: string[];
  /** Backup folders used before `dir`: their backups still list and restore. */
  old_dirs?: string[];
  /** A drive in the PS5 itself (`/mnt/ext0` M.2, `/mnt/usb0` USB) that also gets a copy of each
   *  backup, so saves outlive a reset of the internal storage; "" for none. An engine before
   *  12.6.5 leaves it out (it can't). */
  console_drive?: string;
  /** How backups are arranged in the folder and on the PS5 drive (#886). An engine before
   *  12.6.16 leaves it out (by game only). */
  layout?: BackupLayout;
  /** By user: a game's new folder carries the game's name. */
  game_names?: boolean;
  /** By user: each automatic backup of a PS5 save also leaves a decrypted copy. */
  decrypted_copy?: boolean;
  /** Backups the person starts also keep a copy for other PS5s (the save's own files). An engine
   *  before 14.0.21 leaves it out (it makes none). */
  asked_openable?: boolean;
  /** Folders on the PS5 backed up with the saves (#899). An engine before 12.6.20 leaves it out
   *  (it can't). */
  folders?: string[];
}

/** `by_game`: `<TITLE>/<file>`; `by_user`: `<name>_<id>/Encrypted/<PS5|PS4>/<TITLE>/<file>`. */
export type BackupLayout = "by_game" | "by_user";

/** What became of the copy for other PS5s, of a backup the person started. */
export interface OpenableCopy {
  made: boolean;
  why?: string;
}

/** A folder with PS5 save files that are in no backup. */
export interface LooseSave {
  path: string;
  /** The save images in it (`sdimg_…`). */
  images: string[];
  size: number;
  /** The game, when a folder's name says it. */
  title_id: string | null;
  /** The hex ID of the user, for a copy of the PS5's own folders. */
  user: string | null;
}

/** What a reset of the PS5 would do to one save: `none`: no backup away from the PS5; `old`: it
 *  changed after its last one; `sealed`: backed up as it is now, without a copy for other PS5s. */
export interface ResetSave {
  title_id: string;
  user_id: number;
  state: "none" | "old" | "sealed" | "ok";
  /** Unix seconds. */
  changed_at: number;
  backup_at: number | null;
}

export interface ResetCheck {
  saves: ResetSave[];
  /** Places that could not be looked at: backups there are not counted. */
  unread: { place: string; why: string }[];
  /** Drives of the PS5 whose backups are left out because a reset can take them too: its M.2. */
  not_counted?: string[];
  /** Why the PS5's clock could not be read; null when it was. */
  clock_unread?: string | null;
}

/** What the decrypted copies made with the backups did. */
export interface DecryptedCopyStatus {
  at: number;
  made: number;
  failed: number;
  note: string | null;
}

/** What the last copies to the PS5 drive did. */
export interface ConsoleCopyStatus {
  /** Unix ms of the last copy (or skip). */
  at: number;
  drive: string;
  copied: number;
  skipped: number;
  failed: number;
  /** Why the last one was skipped or failed; null when they all went. */
  note: string | null;
}

/** What a backup asked for does when the save's game is running (#1448): `ask` nothing, `later`
 *  once the game is closed, `now` a copy while the save sits still. */
export type WhileRunning = "ask" | "later" | "now";

/** Of the answer to a backup asked for: `running` is the save's game when it was running. After
 *  `ask` and `later` no backup was made then, and `queued` says it is once that is closed. An
 *  engine before 14.0.22 says neither and makes the backup at once. */
export interface RunningAnswer {
  running?: string | null;
  queued?: boolean;
}

/** A save that is backed up once its game is closed (`addr`: the console's bare IP). */
export interface WaitsForClose {
  addr: string;
  title_id: string;
  user_id: number;
}

/** A Back up now still open on the engine: `saving` (into the backup folder), then, with a PS5
 *  drive chosen for copies, `copying` and `checking` on that `drive` (#1039). */
export interface NowStep {
  title_id: string;
  user_id: number;
  step: string;
  drive?: string | null;
}

/** A PS5 drive a copy of each backup can go to (never the internal storage). */
export interface ConsoleDrive {
  /** `/data`, `/mnt/ext0`, `/mnt/usb1` … */
  path: string;
  /** `internal`: the PS5's own storage; `ext`: M.2 / extended storage; `usb`: a USB drive. An
   *  engine before 12.6.44 offers no `internal`. */
  kind: "internal" | "ext" | "usb";
  total_bytes: number;
  free_bytes: number;
}

export interface SaveBackupStatus {
  running: boolean;
  /** Unix ms of the last finished pass; 0 when none. */
  last_at: number;
  backed_up: number;
  failed: number;
  last_error: string | null;
  /** The last copies to the PS5 drive; null before any (absent from an older engine). */
  console_copy?: ConsoleCopyStatus | null;
  /** The last decrypted copies made with the backups; null before any. */
  decrypted?: DecryptedCopyStatus | null;
}

export interface SaveBackupView {
  settings: SaveBackupSettings;
  status: SaveBackupStatus;
  /** The folder to offer while none is chosen; "" for none. Absent from an engine before 14.0.0. */
  suggested_dir?: string;
}

/** What a backup shows of the game at that moment, as read off the PS5 when it was made. */
export interface SaveMoment {
  /** What the game says about the save ("Slot 1 [Auto] Find Clank · Follow the Phantom"). */
  words?: string;
  /** When the game wrote the save (unix seconds). */
  saved_at: number;
  /** The game's play time by then, as the PS5 counts it. */
  play_secs?: number;
  /** The picture's name, for `pictureUrl`. */
  picture?: string;
  /** The picture is a screenshot; otherwise it is the save's own icon. */
  screenshot?: boolean;
}

export interface SaveBackupFile {
  file: string;
  title_id: string;
  user_id: number;
  /** `YYYY-MM-DD_HHMMSS` (UTC for backups the engine made), `_snap` after it for a snapshot. */
  stamp: string;
  size: number;
  /** `snap`: taken while the game ran (Play › Game › Snapshot). */
  tag?: string;
  /** The PS5 it was made on (its id). Left out for one made by a PS5 that did not say which it is
   *  (Remote Play off), and for an old one on a server. */
  made_on?: string;
  /** Left out for a backup made before 13.1.56, or when the PS5 said nothing about it. */
  moment?: SaveMoment;
}

/** The PS5s the engine knows by the id backups name them by, and the one asked about. */
export interface BackupConsoles {
  here: string | null;
  consoles: { addr: string; id: string }[];
}

/** Takes or restores a backup before it answers. */
const LONG = { timeoutMs: ENGINE_LONG_TIMEOUT_MS };

async function call<T>(path: string, init?: EngineFetchInit): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}/api/save-backup${path}`, {
    ...init,
    headers: init?.body ? { "content-type": "application/json" } : undefined,
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error((body as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
  }
  return body as T;
}

/** Backups to a network share (engine save_backup_server.rs, #592). */
export type ServerBackupMode = "off" | "interval" | "after_close";

export interface ServerBackupSettings {
  mode: ServerBackupMode;
  /** `remote://<connection-id>/<folder>`; "" when none is chosen. */
  target: string;
  every_hours: number;
  /** Minutes between passes (10 to 10080); 0: `every_hours`. Absent from an older engine. */
  every_minutes?: number;
  keep: number;
  /** Consoles to back up (bare IPs); empty: every console. */
  hosts: string[];
  /** Console users to back up; empty: every user. */
  users: number[];
  /** Console users left out, whatever `users` says: "every user but these" without a list of
   *  everyone else on every console. An engine before 13.0.3 leaves it out. */
  users_skip?: number[];
  /** A drive in the PS5 itself (`/data` internal, `/mnt/ext0` M.2, `/mnt/usb0` USB) that also
   *  gets a copy of each backup (#885); "" for none. An engine before 12.6.16 leaves it out. */
  console_drive?: string;
  /** Versions of each save kept on that drive; 0: as many as `keep`. */
  console_keep?: number;
  /** How backups are arranged on the server and the PS5 drive (#886). */
  layout?: BackupLayout;
  game_names?: boolean;
  decrypted_copy?: boolean;
  /** Folders on the PS5 backed up with the saves (#899); absent from an older engine. */
  folders?: string[];
  /** "After a game is closed": a notice on the PS5 when the check that follows ends (#1187);
   *  absent from an engine before 13.1.22. */
  close_notice?: boolean;
}

export interface ServerBackupVerified {
  title_id: string;
  file: string;
  size: number;
  sha256: string;
  entries: number;
}

export interface ServerBackupStatus {
  running: boolean;
  /** Unix ms of the last pass that backed something up or failed; 0 when none. */
  last_at: number;
  last_trigger: "" | "interval" | "closed" | "manual";
  backed_up: number;
  verified: number;
  failed: number;
  last_error: string | null;
  last_verified: ServerBackupVerified | null;
  /** Unix ms of the last time the consoles were looked at. */
  last_check_at: number;
  /** The last copies to the PS5 drive; null before any (absent from an older engine). */
  console_copy?: ConsoleCopyStatus | null;
  /** The last decrypted copies made with the backups; null before any. */
  decrypted?: DecryptedCopyStatus | null;
}

export interface ServerBackupView {
  settings: ServerBackupSettings;
  status: ServerBackupStatus;
  /** Interval mode: Unix ms the next pass is due (0: now); null in the other modes. */
  next_at: number | null;
}

export const serverBackupApi = {
  view: () => call<ServerBackupView>("/server"),
  set: (patch: Partial<ServerBackupSettings>) =>
    call<ServerBackupView>("/server", { method: "PUT", body: JSON.stringify(patch) }),
  runNow: () => call<ServerBackupView>("/server/run", { ...LONG, method: "POST" }),
  list: async (titleId: string) =>
    (await call<{ backups: SaveBackupFile[] }>(`/server/list?title_id=${encodeURIComponent(titleId)}`)).backups,
  restore: (req: { addr: string; title_id: string; file: string; save_path: string; user_id: number }) =>
    call<{ ok: boolean }>("/server/restore", { ...LONG, method: "POST", body: JSON.stringify(req) }),
};

/** Which backup a run is: the network share's or the automatic backups to a folder. */
export type BackupWhich = "share" | "local";

/** A place a backup goes to. */
export type BackupPlace = "share" | "drive" | "local";

/** Where one save (or one place of it) stands in a run. */
export type BackupStep = "waiting" | "reading" | "copying" | "checking" | "verified" | "failed" | "skipped";

export interface BackupDestStatus {
  step: BackupStep;
  /** While copying: 0 to 100. */
  pct?: number;
  error: string | null;
  file: string | null;
  tries: number;
}

/** One save (or console folder) of a run. */
export interface BackupRunItem {
  /** `<console>|<save path>`: what Retry names. */
  id: string;
  host: string;
  /** `ps5`, `ps4`, `switch`, `ps2`, `ps1`, or `folder`. */
  kind: string;
  title_id: string;
  user_id: number;
  path: string;
  /** Bytes as the console lists the save (0: unknown). */
  size: number;
  mtime: number;
  step: BackupStep;
  /** Why it could not be read off the PS5. */
  error: string | null;
  tries: number;
  dests: Partial<Record<BackupPlace, BackupDestStatus>>;
}

export type BackupRunState = "running" | "done" | "stopped" | "cancelled" | "interrupted";

export interface BackupRun {
  id: string;
  which: BackupWhich | null;
  /** `manual`, `auto`, `interval`, `closed`, `continue`, `retry`. */
  trigger: string;
  started_at: number;
  updated_at: number;
  /** 0 while it runs. */
  ended_at: number;
  state: BackupRunState;
  /** `console_gone`, `interrupted`, `cancelled`; null when it went through. */
  reason_code: string | null;
  reason: string | null;
  items: BackupRunItem[];
  /** Consoles that could not be looked at, with why. */
  unreached: Record<string, string>;
  /** Console → the titles that ran: their changed saves are backed up once they are closed. Left
   *  out by an engine before 14.0.22. */
  waiting?: Record<string, string[]>;
}

export interface BackupPlaceCount {
  verified: number;
  failed: number;
  skipped: number;
  left: number;
  first_error: string | null;
}

export interface BackupRunSummary {
  id: string;
  trigger: string;
  started_at: number;
  ended_at: number;
  state: BackupRunState;
  reason_code: string | null;
  reason: string | null;
  total: number;
  verified: number;
  failed: number;
  skipped: number;
  left: number;
  read_failed: number;
  bytes_total: number;
  bytes_done: number;
  first_error: string | null;
  places: Partial<Record<BackupPlace, BackupPlaceCount>>;
}

/** `GET /api/save-backup/runs`: the last run whole and the last runs in short. An engine before
 *  12.6.20 has no such route (the calls throw). */
export interface BackupRunsView {
  run: BackupRun | null;
  summary: BackupRunSummary | null;
  history: BackupRunSummary[];
  /** The engine's clock (Unix ms) when it answered. */
  now: number;
}

/** `GET /api/save-backup/runs/now`: the last run of each kind in short, running or not. An engine
 *  before 14.0.17 has no such route (the call throws). */
export interface BackupRunsNow {
  share: BackupRunSummary | null;
  local: BackupRunSummary | null;
  /** The engine's clock (Unix ms) when it answered. */
  now: number;
}

export const saveBackupRunsApi = {
  now: () => call<BackupRunsNow>("/runs/now"),
  view: (which: BackupWhich) => call<BackupRunsView>(`/runs?which=${which}`),
  cancel: (which: BackupWhich) =>
    call<{ cancelled: boolean }>("/runs/cancel", { method: "POST", body: JSON.stringify({ which }) }),
  /** Continue the last run (`ids` left out) or Retry those saves of it. */
  again: (which: BackupWhich, ids?: string[]) =>
    call<BackupRunsView>("/runs/continue", {
      method: "POST",
      body: JSON.stringify(ids ? { which, ids } : { which }),
    }),
};

/** Where folder backups are listed and restored from (#899). */
export type FolderBackupFrom = "share" | "local" | "drive";

export interface FolderBackup {
  file: string;
  /** `YYYY-MM-DD_HHMMSS` (UTC). */
  stamp: string;
  size: number;
  /** `beforerestore`: the copy kept before a restore replaced the folder. */
  tag: string | null;
  /** Made before folder backups were kept per PS5: listed for every PS5. */
  legacy?: boolean;
}

export const saveFoldersApi = {
  /** Each chosen console folder with its backups in `from`, newest first. */
  list: async (from: FolderBackupFrom, addr = "") =>
    (
      await call<{ folders: Array<{ path: string; backups: FolderBackup[] }> }>(
        `/folders?from=${from}&addr=${encodeURIComponent(addr)}`,
      )
    ).folders,
  /** Whether a console folder may be chosen: the path made plain, or why not. */
  check: (path: string) =>
    call<{ ok: boolean; path?: string; error?: string }>(`/folders/check?path=${encodeURIComponent(path)}`),
  /** Puts a folder backup back where it came from, keeping what is there first. */
  restore: (req: { from: FolderBackupFrom; addr: string; path: string; file: string }) =>
    call<{ ok: boolean }>("/folders/restore", { ...LONG, method: "POST", body: JSON.stringify(req) }),
};

/** A Switch emulator's per-game save. `user_id` keeps the profile's first 7 hex digits
 *  in its lower 28 bits; bit 28 separates EglantinePS5 backups from ProsperoEden. */
export interface SwitchSave {
  title_id: string;
  user_id: number;
  path: string;
  size: number;
  mtime: number;
  kind: "switch";
  /** Omitted by engines that only know ProsperoEden. */
  emulator?: string;
  /** This save's emulator runs now; null when the console did not say. */
  running: boolean | null;
}

/** A PlayStation 2 emulator's save (Crux2 PPSA99249, PS5SX2 PPSA99203; `kind` "ps2") or the
 *  PlayStation emulator PSSwanStation's (PPSA99248; `kind` "ps1"): `title_id` is the emulator's,
 *  and `user_id` tells the two apart (0 its memory cards, 1 its saved states). A save loose in the
 *  emulator's data folder has a `path` such as `/data/PCSX2/*.ps2`; `folder` is where its files
 *  are. */
export interface Ps2Save {
  title_id: string;
  user_id: number;
  path: string;
  size: number;
  mtime: number;
  kind: "ps2" | "ps1";
  emulator: string;
  folder: string;
  /** The emulator runs now; null when the console did not say. */
  running: boolean | null;
}

export const saveBackupApi = {
  view: () => call<SaveBackupView>(""),
  /** `add_hosts`/`remove_hosts` change the console list by what this client knows of its own
   *  roster: several clients can share one engine. `include_hosts`/`skip_hosts` are the person
   *  turning a console on or off (#1047); only turning one on starts a backup at once. */
  set: (
    patch: Partial<SaveBackupSettings> & {
      add_hosts?: string[];
      remove_hosts?: string[];
      include_hosts?: string[];
      skip_hosts?: string[];
    },
  ) =>
    call<SaveBackupView>("", { method: "PUT", body: JSON.stringify(patch) }),
  runNow: () => call<SaveBackupView>("/run", { ...LONG, method: "POST" }),
  pictureUrl: (name: string) =>
    `${getEngineUrl()}/api/save-backup/picture?name=${encodeURIComponent(name)}`,
  list: async (titleId: string) =>
    (await call<{ backups: SaveBackupFile[] }>(`/list?title_id=${encodeURIComponent(titleId)}`)).backups,
  restore: (req: { addr: string; title_id: string; file: string; save_path: string; user_id: number }) =>
    call<{ ok: boolean }>("/restore", { ...LONG, method: "POST", body: JSON.stringify(req) }),
  /** Put a backup `.zip` on this computer back, with the same refusals, backup first and putting
   *  back on failure as `restore`. */
  restoreFile: (req: {
    addr: string;
    title_id: string;
    zip: string;
    save_path: string;
    user_id: number;
    /** Whose save the backup is, when its USB folder says: one of another user (a factory reset
     *  makes new ones), or any going to a user with no save of the game, is made theirs. */
    from_user?: number;
    /** Where on a drive of the PS5 the backup's copy for other PS5s is, if it has one: fetched
     *  and used only when this PS5 can't open the backup. */
    openable?: string;
  }) =>
    call<{ ok: boolean }>("/restore-file", { ...LONG, method: "POST", body: JSON.stringify(req) }),
  /** What a reset of the PS5 would do to each save; changes nothing. `usb`: the save path on the
   *  PS5, `folder`: where whole-PS5 backups are kept, for the backups the engine doesn't know. */
  resetCheck: (req: { addr: string; usb?: string; utc_offset_min: number; folder?: string }) =>
    call<ResetCheck>("/reset-check", { ...LONG, method: "POST", body: JSON.stringify(req) }),
  /** The folders with PS5 save files (`sdimg_…`) in `path` or below it, on a drive of the PS5
   *  (`on_console`) or on the engine's computer. `cut`: not every folder was looked at. */
  loose: (req: { addr: string; path: string; on_console: boolean }) =>
    call<{ found: LooseSave[]; cut: boolean }>("/loose", { ...LONG, method: "POST", body: JSON.stringify(req) }),
  /** Put such files into a user's save of `title_id`, as a backup from another PS5 goes in. The
   *  files are refused when they say they are of another game; `game` is the one they name. */
  looseRestore: (req: { addr: string; path: string; on_console: boolean; title_id: string; to_user: number }) =>
    call<{ ok: boolean; to: string; game?: { title_id: string; name: string } }>("/loose/restore", {
      ...LONG,
      method: "POST",
      body: JSON.stringify(req),
    }),
  /** What to write in a backup zip the app makes itself, so a restore can tell which PS5 and user
   *  it came from, and what game, firmware and app it is of. "" when that can't be said: a
   *  backup is never held up for it. With `folder` (the save's folder on the PS5) it also says
   *  what the save is now, so ask BEFORE reading the save: one written to meanwhile then shows
   *  as changed in "Before you reset this PS5". */
  note: async (addr: string, userId: number, titleId: string, folder?: string) =>
    (
      await call<{ note: string }>(
        `/note?addr=${encodeURIComponent(addr)}&user_id=${userId}&title_id=${encodeURIComponent(titleId)}` +
          (folder ? `&folder=${encodeURIComponent(folder)}` : ""),
      ).catch(() => ({ note: "" }))
    ).note,
  /** Back up a game's save now, while it may be running: a copy taken only while the save sits
   *  still, kept apart from the automatic backups. */
  snapshot: (req: { addr: string; title_id: string; while_running?: WhileRunning }) =>
    call<{ ok: boolean; files: string[] } & RunningAnswer>("/snapshot", { ...LONG, method: "POST", body: JSON.stringify(req) }),
  /** Back up one user's save of a game now, every part of it. */
  now: (req: { addr: string; title_id: string; user_id: number; while_running: WhileRunning }) =>
    call<{ ok: boolean; file: string; openable?: OpenableCopy | null } & RunningAnswer>("/now", { ...LONG, method: "POST", body: JSON.stringify(req) }),
  /** Beside a backup just made to a drive of the PS5 (`backup`, its path there): the small file
   *  that says what it is (`note`: the comment written into the backup), and the copy of the save
   *  folder `folder` for other PS5s. Null: switched off, or the save needs none. */
  openableBeside: async (req: { addr: string; folder: string; backup: string; note?: string }) =>
    (
      await call<{ openable: OpenableCopy | null }>("/openable", {
        ...LONG,
        method: "POST",
        body: JSON.stringify(req),
      })
    ).openable,
  /** "Save as a file for a friend or another PS5" straight into the user's Decrypted folder of
   *  the backup folder (`local`) or the network share (`server`), #886. */
  exportDecrypted: (req: { addr: string; folder: string; to: "local" | "server" }) =>
    call<{ ok: boolean; path: string; file: string }>("/export", {
      ...LONG,
      method: "POST",
      body: JSON.stringify(req),
    }),
  /** The console's M.2 and USB drives a copy of each backup can go to. */
  consoleDrives: async (addr: string) =>
    (await call<{ drives: ConsoleDrive[] }>(`/console/drives?addr=${encodeURIComponent(addr)}`)).drives,
  /** A game's backup copies on the chosen PS5 drive of the console `addr` (bare IP). */
  consoleList: (addr: string, titleId: string) =>
    call<{ drive: string; kind: "internal" | "ext" | "usb" | ""; backups: SaveBackupFile[] }>(
      `/console/list?addr=${encodeURIComponent(addr)}&title_id=${encodeURIComponent(titleId)}`,
    ),
  /** Put a backup copy on the PS5 drive back, as `restore` does (the save there now kept first). */
  consoleRestore: (req: { addr: string; title_id: string; file: string; save_path: string; user_id: number }) =>
    call<{ ok: boolean }>("/console/restore", { ...LONG, method: "POST", body: JSON.stringify(req) }),
  /** Which PS5 is which in `made_on`, also one that is off; `addr` (bare IP) is `here`. */
  consoles: async (addr: string): Promise<BackupConsoles> => {
    const r = await call<Partial<BackupConsoles>>(`/consoles?addr=${encodeURIComponent(addr)}`);
    return { here: r.here ?? null, consoles: r.consoles ?? [] };
  },
  /** The newest backup of each game and user in the backup folder, and what each Back up now
   *  still open on the engine is doing (none from an older engine). */
  latest: async () => {
    const r = await call<{
      latest: Array<{ title_id: string; user_id: number; stamp: string; made_on?: string }>;
      busy?: NowStep[];
      waiting?: WaitsForClose[];
    }>("/latest");
    return { latest: r.latest ?? [], busy: r.busy ?? [], waiting: r.waiting ?? [] };
  },
  /** Switch emulators' saves on a console (bare IP): none when neither has saved. */
  switchSaves: (addr: string) =>
    call<{ saves: SwitchSave[]; running: boolean | null }>(`/switch?addr=${encodeURIComponent(addr)}`),
  /** The PlayStation 2 emulators' and PSSwanStation's cards and saved states on a console (bare
   *  IP). */
  ps2Saves: (addr: string) => call<{ saves: Ps2Save[] }>(`/ps2?addr=${encodeURIComponent(addr)}`),
};
