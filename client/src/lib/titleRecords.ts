/**
 * What the PS5's databases record of a game that would not be removed (#1368), for a bug report:
 * the title the report names, or the one whose uninstall failed last. The engine asks the helper,
 * which only reads. Nothing here is an error for the person: whatever can't be read says why.
 */
import type { ReportForm } from "./reportOutputs";
import { getEngineUrl } from "../state/engine";

interface RecordTable {
  table: string;
  rows?: number;
  blank?: number;
  match?: number;
  error?: string;
  list?: unknown[];
}
export interface TitleRecords {
  title_id: string | null;
  last_uninstall: { title_id: string; sony_rc: string | null; outcome: string; at_ms: number } | null;
  available: boolean;
  /** Why not, when not: `no_title`, `helper_old`, or an error's text. */
  why: string | null;
  records: { db: string; source?: string; error?: string; tables?: RecordTable[] }[];
  truncated: boolean;
}

/** The first title ID in what the person wrote. */
export function titleNamedIn(f: ReportForm): string | null {
  const m = /\b(?:PPSA|CUSA)\d{5}\b/i.exec([f.whatHappened, f.steps, f.doingOther].join("\n"));
  return m ? m[0].toUpperCase() : null;
}

/** Null when there is no title to ask about, or an engine that does not know the question. */
export async function collectTitleRecords(host: string, f: ReportForm, ms: number): Promise<TitleRecords | null> {
  const title = titleNamedIn(f);
  try {
    const r = await fetch(
      `${getEngineUrl()}/api/ps5/title-records?addr=${encodeURIComponent(host)}${title ? `&title_id=${title}` : ""}`,
      { signal: AbortSignal.timeout(ms) },
    );
    if (!r.ok) return null;
    const v = (await r.json()) as TitleRecords;
    return v.title_id && Array.isArray(v.records) ? v : null;
  } catch {
    return null;
  }
}

/** report.md's one line. */
export function titleRecordsLine(r: TitleRecords | null): string[] {
  if (!r?.title_id) return [];
  const of = (d: TitleRecords["records"][number]) => {
    if (d.error) return `${d.db} ${d.error}`;
    const sum = (k: "match" | "blank") => (d.tables ?? []).reduce((n, t) => n + (t[k] ?? 0), 0);
    return `${d.db} ${sum("match")} of its own, ${sum("blank")} without a title ID`;
  };
  const u = r.last_uninstall;
  const parts = r.available ? r.records.map(of) : [`not available (${r.why ?? "?"})`];
  if (u && u.title_id === r.title_id) parts.push(`uninstall ${u.outcome}${u.sony_rc ? ` ${u.sony_rc}` : ""}`);
  return [`Records of ${r.title_id}: ${parts.join("; ")}`];
}
