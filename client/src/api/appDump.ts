import { getEngineUrl } from "../state/engine";
import { mgmtAddr } from "../lib/addr";
import { fsListDir, fsPathExists, fsReadPreview } from "./ps5";

/** What to dump and how (POST /api/ps5/dump). */
export interface AppDumpRequest {
  titleId: string;
  /** The folder the dump goes in (a `<ID>-app` folder is made inside it). */
  dest: string;
  /** Decrypt the game's executables (riskier: see the Dumps screen). */
  decrypt: boolean;
  /** Fake-signed copies of the decrypted executables, for backporting. */
  fself: boolean;
  dlc: boolean;
  /** #1263: a folder on the computer the engine runs on. The game's files go straight there;
   *  only a few small files are made on the PS5 (`dest` is not used then). */
  toComputer?: string;
}

export interface AppDumpResult {
  path: string;
  files: number;
  bytes: number;
  decrypted: number;
  decrypt_failed: number;
  /** Why decryption was skipped ("" when it ran or was not asked for). */
  decrypt_skipped: string;
  dlc: string[];
  fw: string;
  /** Files the game lists whose data is not on the PS5: left out, named in dump-missing.txt. */
  missing?: number;
}

/** The connection ended before the engine said how the dump went: a proxy that waits no longer, a
 *  phone that slept. The dump itself goes on; `dumpRuns` knows how it ends (#1456). */
export class DumpNoAnswer extends Error {}

/** Dump an installed game to a drive on the console. The engine starts the game first when it
 *  is not running (its files exist only then). Follow it with `fsOpStatus(addr, opId)`, stop it
 *  with `fsOpCancel`. Throws "cancelled" when stopped, DumpNoAnswer when the answer never came, else
 *  the helper's cause. `name` is the game's, for the other pages that show this dump. */
export async function appDump(
  transferAddr: string,
  req: AppDumpRequest,
  opId: number,
  name = "",
): Promise<AppDumpResult> {
  const lost = (e: unknown): never => {
    throw new DumpNoAnswer(e instanceof Error ? e.message : String(e));
  };
  const res = await fetch(`${getEngineUrl()}/api/ps5/dump`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      addr: mgmtAddr(transferAddr),
      title_id: req.titleId,
      dest: req.dest,
      decrypt: req.decrypt,
      fself: req.fself,
      dlc: req.dlc,
      op_id: opId,
      ...(name ? { name } : {}),
      ...(req.toComputer ? { to_computer: req.toComputer } : {}),
    }),
  }).catch(lost);
  // Every answer of the engine is JSON: anything else is a proxy's page, or was cut off.
  const out = (await res.json().catch(() => lost(`HTTP ${res.status}`))) as Partial<AppDumpResult> & { error?: string };
  if (!res.ok) throw new Error(typeof out.error === "string" ? out.error : `HTTP ${res.status}`);
  return resultOf(out);
}

function resultOf(out: Partial<AppDumpResult>): AppDumpResult {
  return {
    path: out.path ?? "",
    files: out.files ?? 0,
    bytes: out.bytes ?? 0,
    decrypted: out.decrypted ?? 0,
    decrypt_failed: out.decrypt_failed ?? 0,
    decrypt_skipped: out.decrypt_skipped ?? "",
    dlc: out.dlc ?? [],
    fw: out.fw ?? "",
    missing: out.missing ?? 0,
  };
}

/** A dump the engine runs or ran, whoever started it (`GET /api/ps5/dumps`). */
export interface DumpRun {
  opId: number;
  addr: string;
  name: string;
  req: AppDumpRequest;
  state: "running" | "done" | "failed" | "cancelled";
  /** How long ago it started. */
  agoMs: number;
  result?: AppDumpResult;
  error?: string;
}

/** The engine answers this from memory; after so long it does not. */
export const DUMPS_WAIT_MS = 10_000;

/** The running dumps and the last finished ones, oldest first; null from an engine before 14.0.23,
 *  which keeps no list. Throws when the engine doesn't answer. */
export async function dumpRuns(): Promise<DumpRun[] | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), DUMPS_WAIT_MS);
  const res = await fetch(`${getEngineUrl()}/api/ps5/dumps`, { signal: ctl.signal }).finally(() => clearTimeout(timer));
  if (res.status === 404 || res.status === 405) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const out = (await res.json()) as { now?: number; dumps?: Array<Record<string, unknown>> };
  if (!Array.isArray(out.dumps)) return [];
  return out.dumps.map((d) => ({
    opId: Number(d.op_id),
    addr: String(d.addr ?? ""),
    name: String(d.name || d.title_id || ""),
    req: {
      titleId: String(d.title_id ?? ""),
      dest: String(d.dest ?? ""),
      decrypt: d.decrypt === true,
      fself: d.fself === true,
      dlc: d.dlc === true,
      ...(d.to_computer ? { toComputer: String(d.to_computer) } : {}),
    },
    state: d.state as DumpRun["state"],
    agoMs: Math.max(0, Number(out.now ?? 0) - Number(d.started_at ?? 0)),
    ...(d.result ? { result: resultOf(d.result as Partial<AppDumpResult>) } : {}),
    ...(d.error ? { error: String(d.error) } : {}),
  }));
}

/** A finished dump, from its dump-info.json. */
export interface DumpRecord extends Partial<AppDumpResult> {
  folder: string;
  title_id?: string;
  /** Seconds since the epoch. */
  time?: number;
  incomplete?: boolean;
  /** Cut off or stopped, and the helper goes on with it when the same dump is started again. */
  goesOn?: boolean;
}

/** What the helper keeps in a dump's folder until the dump is finished (AD_JOURNAL in
 *  payload/include/app_dump_int.h). An older helper doesn't, and can't go on. */
const DUMP_JOURNAL = ".ps5u-dump-journal";

/** Whether the helper can go on with the dump in `folder` (`<root>/<ID>-app`, or `<ID>` for a PS4
 *  game): it was cut off itself, or one of its add-ons beside it was. `false` when the PS5 doesn't
 *  answer. */
export async function dumpGoesOn(transferAddr: string, folder: string, siblings?: string[]): Promise<boolean> {
  const cut = folder.lastIndexOf("/");
  const root = folder.slice(0, cut);
  const id = folder.slice(cut + 1, cut + 10);
  const names =
    siblings ??
    (await fsListDir(transferAddr, root).catch(() => [])).filter((e) => e.kind === "dir").map((e) => e.name);
  const addons = names.filter((n) => n.includes(`-${id}_00-`) && n.endsWith("-ac")).map((n) => `${root}/${n}`);
  // The second name: the PS5 went off while a new one took the place of the last.
  for (const f of [folder, ...addons])
    for (const end of ["", ".ps5u-part"])
      if (await fsPathExists(transferAddr, `${f}/${DUMP_JOURNAL}${end}`)) return true;
  return false;
}

/** The dumps of `titleId` in `root` (its `<ID>-app` folder, with its dump-info.json when it has one). */
export async function listDumps(transferAddr: string, root: string, titleId: string): Promise<DumpRecord[]> {
  let entries;
  try {
    entries = await fsListDir(transferAddr, root);
  } catch {
    return [];
  }
  const all = entries.filter((e) => e.kind === "dir");
  const names = all.map((e) => e.name);
  const dirs = all.filter((e) => e.name.toUpperCase().startsWith(titleId.toUpperCase()));
  return Promise.all(
    dirs.map(async (d): Promise<DumpRecord> => {
      const folder = `${root}/${d.name}`;
      const goesOn = await dumpGoesOn(transferAddr, folder, names);
      try {
        const r = await fsReadPreview(transferAddr, `${folder}/dump-info.json`, 16 * 1024);
        const info = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0))));
        return { ...info, folder, incomplete: goesOn, goesOn };
      } catch {
        // No record: stopped before it finished, or made by another tool.
        return { folder, title_id: d.name.slice(0, 9), incomplete: true, goesOn, time: d.mtime };
      }
    }),
  );
}

/** Where installed games are: the internal drive, and the M.2 and USB drives set up for games. */
const INSTALL_ROOTS = ["/user", "/mnt/ext0/user", "/mnt/ext1/user"];
/** Add-ons looked at one by one, at most: more only make a guess a little better. */
const DLC_MAX = 32;

/**
 * The least a dump of this installed game takes (#1380), from the size of its packages: they are
 * compressed, and a dump is not (412 GB became 520). Its files can only be counted while the game runs, and the helper does that as the dump starts.
 * null: nothing is known (a game that was added as a folder has no package).
 */
export async function dumpSize(transferAddr: string, titleId: string, dlc: boolean): Promise<number | null> {
  const list = (path: string) => fsListDir(transferAddr, path).catch(() => []);
  const packages = async (path: string) =>
    (await list(path)).reduce((n, e) => n + (e.kind !== "dir" && /\.pkg$/i.test(e.name) ? e.size : 0), 0);
  const id = titleId.toUpperCase();
  const sizes = await Promise.all(
    INSTALL_ROOTS.map(async (root) => {
      const [game, update] = await Promise.all([packages(`${root}/app/${id}`), packages(`${root}/patch/${id}`)]);
      let addons = 0;
      if (dlc)
        for (const l of (await list(`${root}/addcont/${id}`)).filter((e) => e.kind === "dir").slice(0, DLC_MAX))
          addons += await packages(`${root}/addcont/${id}/${l.name}`);
      return { game, rest: update + addons };
    }),
  );
  if (!sizes.some((s) => s.game > 0)) return null;
  return sizes.reduce((n, s) => n + s.game + s.rest, 0);
}
