/**
 * "Install through <computer>" (#1170): a package on a network share, installed by a PS5Upload that
 * has the same share saved, on a computer or a NAS, where its owner turned "Install for the PS5
 * page" on. That install dials the console, so it can use a USB network adapter; one the console
 * reads from the share itself can not. The page only asks and shows how it goes
 * (payload/src/install_help.c).
 *
 * The helper is asked what is on offer when the Games section or an install dialog opens, and after
 * that only while a dialog is open or an install of this kind is under way.
 */
import { useEffect, useState } from "react";
import { ApiError, call } from "../api";
import { installCauseText } from "../files/pkg";
import { t } from "../strings";
import { latestOnly } from "../ui/latest";
import { pollWhileSignedIn } from "../ui/tokenPoll";

export interface HelpOffer {
  engine: string;
  /** The device's name. */
  name: string;
  /** Ids of the console's saved shares it can open. */
  shares: string[];
}

export type HelpState = "waiting" | "taken" | "running" | "done" | "failed";

export interface HelpRequest {
  id: number;
  engine: string;
  name: string;
  title: string;
  state: HelpState;
  percent: number;
  /** Which package of `parts`, from 0. */
  part: number;
  parts: number;
  /** Why it failed (a token). */
  reason: string;
  note: string;
  /** Stop was asked while it ran. */
  stopping: boolean;
  /** What the console has read of the current package, and its size; 0 of 0: not known. */
  bytesDone: number;
  bytesTotal: number;
  /** Since it began to run; null: not known. */
  elapsedS: number | null;
}

export interface InstallHelp {
  offers: HelpOffer[];
  requests: HelpRequest[];
}

const EMPTY: InstallHelp = { offers: [], requests: [] };
/** The packages one request can hold (install_help.h INSTALL_HELP_FILES). */
export const HELP_FILES_MAX = 4;
const STATES: readonly string[] = ["waiting", "taken", "running", "done", "failed"];

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const list = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];

/** The helper's answer, however odd. */
export function parseInstallHelp(raw: unknown): InstallHelp {
  if (!raw || typeof raw !== "object") return EMPTY;
  const r = raw as Record<string, unknown>;
  return {
    offers: list(r.offers)
      .filter((o) => str(o.engine) && str(o.name))
      .map((o) => ({
        engine: str(o.engine),
        name: str(o.name),
        shares: Array.isArray(o.shares) ? o.shares.filter((s): s is string => typeof s === "string") : [],
      })),
    requests: list(r.requests)
      .filter((q) => num(q.id) > 0 && STATES.includes(str(q.state)))
      .map((q) => ({
        id: num(q.id),
        engine: str(q.engine),
        name: str(q.name),
        title: str(q.title),
        state: str(q.state) as HelpState,
        percent: Math.min(100, Math.max(0, num(q.percent))),
        part: num(q.part),
        parts: Math.max(1, num(q.parts)),
        reason: str(q.reason),
        note: str(q.note),
        stopping: q.stopping === true,
        bytesDone: num(q.bytes_done),
        bytesTotal: num(q.bytes_total),
        elapsedS: typeof q.elapsed_s === "number" ? num(q.elapsed_s) : null,
      })),
  };
}

/** The offers that can install all of `ats` (the packages' "smb://<share>/<path>"). */
export function offersFor(h: InstallHelp, ats: readonly string[]): HelpOffer[] {
  if (!ats.length || ats.length > HELP_FILES_MAX) return [];
  const ids = ats.map((at) => /^smb:\/\/([0-9a-f]{8})\/.+\.f?pkg$/i.exec(at)?.[1] ?? "");
  if (!ids[0] || ids.some((id) => id !== ids[0])) return [];
  return h.offers.filter((o) => o.shares.includes(ids[0]));
}

export const helpActive = (r: HelpRequest) => r.state === "waiting" || r.state === "taken" || r.state === "running";

/** At most `max` bytes of UTF-8, cut between characters. */
export function cutBytes(s: string, max: number): string {
  const enc = new TextEncoder();
  let out = "";
  let n = 0;
  for (const c of Array.from(s)) {
    n += enc.encode(c).length;
    if (n > max) break;
    out += c;
  }
  return out;
}

export interface HelpAsk {
  engine: string;
  paths: string[];
  name: string;
  replace?: boolean;
  rename?: { at: string; name: string; all: boolean } | null;
}

/** /api/install-help/request's body. */
export function askBody(a: HelpAsk): Record<string, unknown> {
  const at = a.rename ? a.paths.indexOf(a.rename.at) : -1;
  return {
    engine: a.engine,
    paths: a.paths,
    // eslint-disable-next-line no-control-regex -- the helper refuses a name with control characters
    name: cutBytes(a.name.replace(/[\u0000-\u001f\u007f]/g, " "), 120).trim() || "PKG",
    ...(a.replace ? { replace: true } : {}),
    ...(a.rename && at >= 0 ? { rename: a.rename.name, rename_at: at, ...(a.rename.all ? { rename_all: true } : {}) } : {}),
  };
}

/* ---- what it says ---- */

/** Why an install through another device did not work, as a sentence. */
export function helpReasonText(reason: string): string {
  if (reason === "not_taken" || reason === "not_offered") return t("cw_ihelp_err_not_taken");
  if (reason === "lost" || reason === "reply_lost") return t("cw_ihelp_err_lost");
  if (reason === "source_gone") return t("cw_ihelp_err_source");
  if (reason === "stream_unreachable" || reason === "stream_proxy") return t("cw_ihelp_err_reach");
  if (reason === "base_missing") return t("cw_ihelp_err_base");
  const same: Record<string, string> = {
    busy: "pkg_install_busy",
    destructive_guard: "pkg_install_already_installed",
    image_mounted: "pkg_install_image_mounted",
    stalled: "pkg_install_stalled",
  };
  return (same[reason] ? installCauseText(same[reason]) : null) ?? t("cw_ihelp_err_other");
}

export interface HelpLine {
  tone: "info" | "error";
  text: string;
}

/** One request as a line. */
export function helpLine(r: HelpRequest): HelpLine {
  const { name, title } = r;
  if (r.state === "done") {
    const kept = r.note === "name_kept" ? ` ${t("cw_ihelp_name_kept")}` : "";
    return { tone: "info", text: `${t("cw_ihelp_done", { name, title })}${kept}` };
  }
  if (r.state === "failed") {
    if (r.reason === "cancelled") return { tone: "info", text: t("cw_ihelp_stopped", { title }) };
    const why = helpReasonText(r.reason);
    // After "lost" the install may well go on: no invitation to start a second one.
    const here = r.reason === "lost" || r.reason === "reply_lost" ? "" : ` ${t("cw_ihelp_here")}`;
    return { tone: "error", text: `${t("cw_ihelp_failed", { name, title, reason: why })}${here}` };
  }
  if (r.stopping) return { tone: "info", text: t("cw_ihelp_stopping", { title }) };
  if (r.state !== "running") return { tone: "info", text: t("cw_ihelp_waiting", { name, title }) };
  const of = r.parts > 1 ? ` (${r.part + 1}/${r.parts})` : "";
  return { tone: "info", text: t("cw_ihelp_running", { name, title: `${title}${of}`, n: Math.floor(r.percent) }) };
}

/** Why the page's ask was refused, as a sentence; null when the page says it already (a 401). */
export function askErrorText(err: unknown): string | null {
  if (err instanceof ApiError && err.status === 401) return null;
  return helpReasonText(err instanceof ApiError ? err.code : "");
}

/* ---- the page's one copy ---- */

export const HELP_BUSY_MS = 2000;
export const HELP_DIALOG_MS = 5000;

let now: InstallHelp = EMPTY;
/** Requests this page saw under way: their end is shown; an older one's is not. */
const seen = new Set<number>();
const dismissed = new Set<number>();
const listeners = new Set<() => void>();
let dialogs = 0;
let stopPoll: (() => void) | null = null;
let pollMs = 0;
const order = latestOnly();

/** The requests to show: those under way, and the ends of those this page saw. */
export function shownRequests(h: InstallHelp, saw: ReadonlySet<number>, gone: ReadonlySet<number>): HelpRequest[] {
  return h.requests.filter((r) => helpActive(r) || (saw.has(r.id) && !gone.has(r.id)));
}

async function read(): Promise<void> {
  const n = order.start();
  try {
    const got = parseInstallHelp(await call<unknown>("/api/install-help"));
    if (!order.take(n)) return;
    now = got;
    for (const r of got.requests) if (helpActive(r)) seen.add(r.id);
    listeners.forEach((fn) => fn());
  } catch {
    // Not answering, or a helper without it: what is shown stays.
  }
  schedule();
}

function schedule(): void {
  const want = !listeners.size ? 0 : now.requests.some(helpActive) ? HELP_BUSY_MS : dialogs ? HELP_DIALOG_MS : 0;
  if (want === pollMs) return;
  stopPoll?.();
  stopPoll = null;
  pollMs = want;
  if (!want) return;
  let first = true;
  stopPoll = pollWhileSignedIn(() => {
    // pollWhileVisible runs at once: the read that scheduled this one just happened.
    if (first) {
      first = false;
      return;
    }
    return read();
  }, want);
}

function watch(fn: () => void, dialog: boolean): () => void {
  listeners.add(fn);
  if (dialog) dialogs++;
  void read();
  return () => {
    listeners.delete(fn);
    if (dialog) dialogs--;
    schedule();
  };
}

/** Reads it again now. */
export const refreshInstallHelp = read;

/** The offers and requests, kept fresh while shown. `dialog`: an install dialog, where an offer may
 *  appear or end while it is open. */
export function useInstallHelp(dialog = false): { help: InstallHelp; shown: HelpRequest[]; dismiss: (id: number) => void } {
  const [, tick] = useState(0);
  useEffect(() => watch(() => tick((n) => n + 1), dialog), [dialog]);
  return {
    help: now,
    shown: shownRequests(now, seen, dismissed),
    dismiss: (id) => {
      dismissed.add(id);
      listeners.forEach((fn) => fn());
    },
  };
}

/** Asks `a.engine` to install; throws the helper's refusal. */
export async function askInstall(a: HelpAsk): Promise<void> {
  const r = await call<{ id?: unknown }>("/api/install-help/request", askBody(a));
  if (!r || typeof r.id !== "number") throw new ApiError(500, "bad_reply");
  seen.add(r.id);
  await read();
}

export async function stopInstallHelp(id: number): Promise<void> {
  try {
    await call("/api/install-help/cancel", { id });
  } catch {
    // It ended meanwhile: the read says how.
  }
  await read();
}
