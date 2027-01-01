/**
 * Collects everything a bug report carries (spec §3.1, §4.1). Every selected source runs under
 * its own time limit; one that fails or times out is named in MISSING.txt with the reason, and
 * the rest of the report is built anyway. Nothing here redacts: the save step does it once over
 * every file (Rust on desktop, `createRedactor` in the browser), so an address has the same
 * `<ip-N>` everywhere.
 */
import type { BundleEntry } from "./browserBugBundle";
import { appLogJsonl, currentAppLog, engineLogText } from "./browserBugBundle";
import { buildDiagnosticBundle } from "./diagnosticBundle";
import { collectEngineDiagnostics } from "./engineDiagnostics";
import type { EventCat } from "./eventRecord";
import { buildPs5Snapshot } from "./ps5Snapshot";
import { reportMarkdown, type ReportForm } from "./reportOutputs";
import { fetchTimeline, filterCats, formatLine } from "./reportTimeline";
import { getEngineUrl } from "../state/engine";
import type { HwStorage, Volume } from "../api/ps5";
import { formatBytes, formatBytesDecimal } from "./format";
import { levelsSummary } from "../state/diagSettings";
import { invoke } from "./invokeLogged";
import { collectMedia, collectPayloads, collectRpClientSessions, collectSystem } from "./reportExtras";
import { collectControllers, controllerLines, type ControllersReport } from "./controllersReport";
import { deviceVideoLine } from "./androidVideoTools";
import { rpClientSessions } from "./rpClientSessions";
import { rpRefusals } from "./rpRefusals";
import { collectTitleRecords, titleRecordsLine } from "./titleRecords";

export type SourceId =
  | "app_journal"
  | "engine_journal"
  | "engine_log"
  | "app_log"
  | "crash_reports"
  | "helper_log"
  | "helper_ftp"
  | "console_logs"
  | "jobs"
  | "settings"
  | "system"
  | "media"
  | "controllers"
  | "payloads";
export const SOURCE_IDS: readonly SourceId[] = [
  "app_journal",
  "engine_journal",
  "engine_log",
  "app_log",
  "crash_reports",
  "helper_log",
  "helper_ftp",
  "console_logs",
  "jobs",
  "settings",
  "system",
  "media",
  "controllers",
  "payloads",
];

/** Milliseconds each source may take. The console snapshot makes several calls, so it gets longer. */
export const TIMEOUTS = { snapshot: 12_000, ftp: 9_000, engine: 5_000, probe: 6_000 } as const;
/** Above this the oldest timeline lines are dropped. Every file is capped so the zip stays well
 *  under the engine's 64 MB limit and a report can be posted. */
const TIMELINE_MAX_BYTES = 16 << 20;
/** The most of one log the report keeps (the newest part). The desktop builder caps the files it
 *  reads from disk itself (bug_report.rs), with the same note in MISSING.txt. */
export const LOG_MAX_BYTES = 4 << 20;

/** The newest `max` characters of `text`, starting on a line, and how much was left out. */
export function keepNewest(text: string, max: number): { text: string; cut: number } {
  if (text.length <= max) return { text, cut: 0 };
  let start = text.length - max;
  const nl = text.indexOf("\n", start);
  if (nl !== -1 && nl - start < 4096) start = nl + 1;
  return { text: text.slice(start), cut: start };
}

/** report.md's extra environment lines: the OS as the OS says it, the web view, the log levels,
 *  the controllers and what became of the PS5's controller effects. */
export function envLines(
  levels: ReturnType<typeof levelsSummary>,
  system: Awaited<ReturnType<typeof collectSystem>> | null,
  controllers: ControllersReport | null = null,
): string[] {
  const out: string[] = [];
  if (system?.os_name || system?.os_version)
    out.push(
      `OS: ${[system.os_name, system.os_version].filter(Boolean).join(" ")}${system.machine_model ? ` on ${system.machine_model}` : ""}`,
    );
  if (system?.webview_version) out.push(`Web view: ${system.webview_version}`);
  const cats = Object.entries(levels.categories)
    .map(([c, l]) => `${c}=${l}`)
    .join(", ");
  out.push(
    `Log levels: ${levels.level}${cats ? ` (${cats})` : ""}${levels.raised && levels.until ? `, raised until ${levels.until}` : ""}`,
  );
  out.push(...controllerLines(controllers));
  const device = rpClientSessions().filter((s) => s.device_video).pop();
  if (device?.device_video) out.push(`Picture drawn by the Android device, last Remote Play session with it${device.ended_at === null ? " (still running)" : ""}: ${deviceVideoLine(device.device_video)}`);
  return out;
}

function mib(n: number): string {
  return `${(n / (1 << 20)).toFixed(1)} MiB`;
}

export interface BuildOptions {
  form: ReportForm;
  since: number;
  until: number;
  cats: ReadonlySet<EventCat>;
  sources: ReadonlySet<SourceId>;
  /** Console addresses the report is about (the first is the form's console). */
  consoles: string[];
  /** Attached screenshots (browser) as base64. Desktop passes gallery paths to the save step. */
  images: { name: string; base64: string }[];
  /** Desktop reads its own log files from disk; the browser has to send them. */
  platform: "desktop" | "browser";
  onProgress?(id: SourceId, state: "running" | "ok" | "missing"): void;
}

export interface Missing {
  source: SourceId;
  reason: string;
}

export interface BuiltReport {
  entries: BundleEntry[];
  missing: Missing[];
  filename: string;
  /** The last warnings and errors, formatted: the GitHub issue's log excerpt. */
  problemLines: string[];
  /** What the desktop builder reads from disk itself (its include flags). */
  desktop: { engine_log: boolean; app_logs: boolean; crash_reports: boolean };
}

export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** The console's folder in the zip. Not named after its address: zip paths are not redacted. */
function consoleDir(_host: string): string {
  return "console";
}

/** Stored copies of the mesh state (lib/meshShare.ts): summarized, never copied. */
const MESH_STATE_KEYS = new Set(["ps5upload.mesh_state.v2"]);

/** "<summary: N entries, M consoles>" for a stored mesh state. */
export function meshStateSummary(raw: string | null): string {
  try {
    const p = JSON.parse(raw ?? "null") as { m?: Record<string, unknown> } | null;
    const keys = Object.keys(p?.m ?? {});
    const consoles = keys.filter((k) => k.startsWith("c:") && !k.slice(2).includes(":")).length;
    return `<summary: ${keys.length} entries, ${consoles} consoles>`;
  } catch {
    return "<summary: unreadable>";
  }
}

/** Links kept in settings (recent install links, a friend's invite) keep their host and path
 *  only: a query string or #fragment can hold a signed download's token, an invite key (#i=) or
 *  a phone link key (#t=). Exported for tests. */
export function scrubUrls(text: string): string {
  return text.replace(/\b(https?:\/\/[^\s"'?#\\]+)([?#][^\s"'\\]*)/gi, (_m, base: string, rest: string) =>
    `${base}${rest[0]}<removed>`,
  );
}

/** The app's stored settings for settings.json. Exported for tests. */
export function settingsSnapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      // Report drafts are the form itself, already in report.json; the console list holds the
      // Remote Play wake keys (report.json's diagnostic carries it without them). The account
      // IDs set from Accounts are kept as {"id","name"} per user: a PSN account ID and the
      // user's name, under field names the redaction does not take for private ones.
      if (
        !k ||
        !k.startsWith("ps5upload.") ||
        k.startsWith("ps5upload.bugReportDraft.") ||
        k.startsWith("ps5upload.roster.") ||
        k.startsWith("ps5upload.account_ids.")
      )
        continue;
      if (MESH_STATE_KEYS.has(k)) {
        // The mesh's copy of the console list keeps each console field under
        // "c:<address>:<field>", the Remote Play wake keys among them, where the key-name
        // redaction cannot see them. Its size says enough; the shared settings are here anyway.
        out[k] = meshStateSummary(localStorage.getItem(k));
        continue;
      }
      out[k] = scrubUrls(localStorage.getItem(k) ?? "");
    }
  } catch {
    // storage unavailable: an empty settings file says so
  }
  return out;
}

const README = `ps5upload bug report
====================

report.md         What happened, in the reporter's words, and the environment.
report.json       The same, machine-readable, plus engine and console state, and what each
                  feature was doing: engine.features (Remote Play: the session running and
                  the last one's start, stages and end; Play Together: guests' stages,
                  round trip, skipped pictures; phone controllers and watch party; Go live
                  destinations as service + host; saved remote connections; the mesh; the
                  lists of download links (engine.features.archive_links): each list's state,
                  counts, what it failed with and its last steps, with packages by name
                  and archives by kind only),
                  ps5.features (Hush, the cheats engine, the console's network shares),
                  diagnostic.app_links (ps5upload:// links).
                  log_levels: the log levels in force (global, per category, a raise and
                  its end). system: the OS's real name and version, the machine's model,
                  CPU and memory, the web view's version, uptimes. media: what this web
                  view can decode (H.264, HEVC, Opus, the media player, WebGL 2); in the
                  Linux app also media.linux: GStreamer's video decoders with their ranks,
                  whether the graphics card's wins, and which libva was loaded.
                  remote_play_client: the page's last Remote Play sessions (decoder path,
                  failures with their config, fallbacks; device_video: where the Android
                  device draws the picture itself, with or without the picture tools,
                  pictures drawn and skipped, ms each, screenshots); engine.features.remote_play.sessions
                  has the engine's side of the same sessions (stages, refusals, the end).
                  remote_play_refusals: each refused start with its code, whether the helper
                  was up, seconds since the console last did not answer, the console's id.
                  controllers: each controller as the web view's Gamepad API shows it (name
                  with its vendor and product ids, layout, axes, buttons, vibration actuator
                  and its effects), which reader the app uses for it, and the ones seen
                  earlier in this run; whether the web view has WebHID and WebUSB;
                  ps5_feedback: per Remote Play session, how many rumble levels, trigger
                  effects, haptics frames and light-bar colours the PS5 sent and where each
                  went (a DualSense over HID, the Gamepad API's vibration, nowhere);
                  desktop_app: the Sony controllers the desktop app's own reader sees (ids,
                  USB or Bluetooth) and whether effects reach one; android_app: the Android
                  app's inventory (every input device with its ids, sources, axes and
                  gamepad keys, vibrators, lights and sensors; the device's vibrator; sound
                  outputs; USB devices by id; what an app may see of /dev/hidraw, /dev/uhid
                  and /dev/input; the build's manufacturer, model, device and features).
                  Never a serial number, a Bluetooth address or an account.
                  engine.features.host: the engine's computer, with its network interfaces
                  by kind and MTU. engine.features.saves: the last restore of a save backup
                  (which way it went, the PS5's firmware and the backup's, how it ended) and
                  the last check before a reset (counts only). payloads: what runs on the console as a payload and what
                  Payload Manager stores, with versions.
                  engine.features.play_sessions: per PS5, how many of its finished game
                  sessions the app keeps for the play time card, the first and last day, how
                  many games and users they name, how many had a day that could not be read,
                  and the firmware. Numbers and two days: no game, no user, no session.
                  title_records: for the title ID named in the report, or the game whose
                  uninstall failed last: its rows in the PS5's app.db and appinfo.db and the
                  rows that name no title (ids and states only, no names, paths or accounts),
                  and what the PS5's uninstall answered.
drives.txt        Each drive's numbers as the PS5 helper reads them, in bytes (and in GiB and
                  GB): total, free (what a writer can take), what an upload may use, what is
                  likely to fit; and for internal storage what the PS5 holds back. For telling
                  why the app's free space differs from the PS5's own Storage screen.
timeline.txt      App, engine and PS5 helper events for the chosen time range, oldest first.
timeline.jsonl    The same events, one JSON object per line.
MISSING.txt       Everything that was asked for but could not be read, and why, and every log
                  that was cut to fit (the newest part is kept).
console/          Logs read from the PS5: the helper's stderr.log, klog, syslog.
logs/             The app's and the engine's own logs.
screenshots/      Pictures the reporter attached.

Addresses, MAC addresses, home folders and serials are replaced when redaction is on
(<ip-1> is the same console in every file); pairing keys, pairing PINs and tokens are always
removed.
Feature states are counts and names only: never stream keys or URLs, invite keys or codes,
resume tokens, phone link keys, passcodes, share or archive passwords, download links or user
names.
`;

/** One number in bytes, then as the app shows it (GiB) and as the PS5's Storage screen does (GB). */
function bytesLine(label: string, n: number | undefined): string {
  if (n === undefined || n === null || !isFinite(n)) return `  ${label}: (not reported)`;
  return `  ${label}: ${n} bytes = ${formatBytes(n)} = ${formatBytesDecimal(n)}`;
}

/**
 * drives.txt: each drive's raw counters from the helper (statfs: total = f_blocks x f_bsize,
 * free = f_bavail x f_bsize), so a free-space mismatch with the PS5's Storage screen can be
 * explained from the zip (#1014). Null when the console sent no volume list.
 */
export function drivesText(volumes: Volume[] | null | undefined, hw: HwStorage | null | undefined): string | null {
  if (!volumes?.length && !hw) return null;
  const out = [
    "Drives as the PS5 helper reads them (filesystem counters, not the PS5 Storage screen).",
    "total = f_blocks x f_bsize; free = f_bavail x f_bsize (what a writer can take).",
    "1 GiB = 1,073,741,824 bytes (this app); 1 GB = 1,000,000,000 bytes (the PS5's Storage screen).",
    "",
  ];
  for (const v of volumes ?? []) {
    if (v.is_placeholder) continue;
    out.push(`${v.path}  (${v.fs_type}${v.mount_from ? `, ${v.mount_from}` : ""}, ${v.writable ? "rw" : "ro"})`);
    out.push(bytesLine("total", v.total_bytes));
    out.push(bytesLine("free", v.free_bytes));
    out.push(bytesLine("used (total - free)", Math.max(0, v.total_bytes - v.free_bytes)));
    out.push(bytesLine("working margin", v.safety_reserve_bytes));
    out.push(bytesLine("an upload may use", v.allocatable_bytes));
    out.push(bytesLine("likely to fit", v.likely_fits_bytes));
    out.push("");
  }
  if (hw) {
    out.push("Internal storage (hw_storage: the same counters, summed over the console's own partitions)");
    out.push(bytesLine("user total", hw.user_total_bytes));
    out.push(bytesLine("user free (f_bavail)", hw.user_free_bytes));
    out.push(bytesLine("held back by the PS5 (f_bfree - f_bavail)", hw.user_reserved_bytes));
    out.push(bytesLine("system data total", hw.system_data_total_bytes));
    out.push(bytesLine("system data free", hw.system_data_free_bytes));
    out.push(bytesLine("system ex total", hw.system_ex_total_bytes));
    out.push(bytesLine("system ex free", hw.system_ex_free_bytes));
    out.push(bytesLine("all total", hw.total_bytes));
    out.push(bytesLine("all free", hw.free_bytes));
    out.push(bytesLine("all used", hw.used_bytes));
    out.push(bytesLine("all held back", hw.reserved_bytes));
  }
  return out.join("\n").trimEnd() + "\n";
}

export async function buildReport(o: BuildOptions): Promise<BuiltReport> {
  const entries: BundleEntry[] = [];
  const missing: Missing[] = [];
  const want = (s: SourceId) => o.sources.has(s);
  const run = async <T>(id: SourceId, ms: number, work: () => Promise<T>): Promise<T | null> => {
    o.onProgress?.(id, "running");
    try {
      const v = await withTimeout(work(), ms, id);
      o.onProgress?.(id, "ok");
      return v;
    } catch (e) {
      missing.push({ source: id, reason: e instanceof Error ? e.message : String(e) });
      o.onProgress?.(id, "missing");
      return null;
    }
  };

  // Timeline: the two journals, merged.
  let problemLines: string[] = [];
  let dropped = { engine: 0, app: 0 };
  if (want("engine_journal") || want("app_journal")) {
    const tl = await run("engine_journal", TIMEOUTS.engine + 1_000, () => fetchTimeline(o.since, o.until));
    if (tl) {
      if (tl.engineError && want("engine_journal")) missing.push({ source: "engine_journal", reason: tl.engineError });
      dropped = { engine: tl.engineDropped, app: tl.appDropped };
      let events = filterCats(tl.events, o.cats).filter(
        (e) => (e.src === "app" ? want("app_journal") : want("engine_journal")),
      );
      let jsonl = events.map((e) => JSON.stringify(e)).join("\n");
      let trimmed = 0;
      while (jsonl.length > TIMELINE_MAX_BYTES && events.length > 0) {
        const cut = Math.ceil(events.length / 10);
        events = events.slice(cut);
        trimmed += cut;
        jsonl = events.map((e) => JSON.stringify(e)).join("\n");
      }
      const text = events.map((e) => formatLine(e)).join("\n");
      entries.push({ path: "timeline.txt", text: trimmed ? `(${trimmed} oldest events left out to fit)\n${text}` : text });
      entries.push({ path: "timeline.jsonl", text: jsonl });
      problemLines = events
        .filter((e) => e.level !== "info")
        .slice(-30)
        .map((e) => formatLine(e));
    }
  }

  // The console: helper logs (live), klog/syslog, its snapshot for report.json.
  let ps5: unknown = null;
  if (want("helper_log") || want("console_logs")) {
    const snap = await run(want("console_logs") ? "console_logs" : "helper_log", TIMEOUTS.snapshot, () =>
      buildPs5Snapshot({ redact: false, host: o.consoles[0] }),
    );
    const host = o.consoles[0] ?? "console";
    if (snap) {
      ps5 = snap.snapshot;
      const s = snap.snapshot as { volumes?: Volume[] | null; hw_storage?: HwStorage | null };
      const drives = drivesText(s.volumes, s.hw_storage);
      if (drives) entries.push({ path: "drives.txt", text: drives });
      if (want("console_logs") && !snap.klog && !snap.syslog) {
        // An unreachable console is not an error from the snapshot: it just has nothing to read.
        const errs = (snap.snapshot as { errors?: Record<string, string> }).errors ?? {};
        const why = Object.entries(errs).map(([k, v]) => `${k}: ${v}`).join("; ");
        missing.push({ source: "console_logs", reason: why || "the console was not connected" });
      }
      if (want("console_logs")) {
        if (snap.klog) entries.push({ path: `${consoleDir(host)}/klog.txt`, text: snap.klog });
        if (snap.syslog) entries.push({ path: `${consoleDir(host)}/syslog.txt`, text: snap.syslog });
      }
      if (want("helper_log"))
        for (const f of snap.payload_logs) entries.push({ path: `${consoleDir(host)}/${f.name}`, text: f.text });
    }
    const gotStderr = !!snap?.payload_logs.some((f) => f.name === "stderr.log" && f.text);
    if (want("helper_log") && !gotStderr) {
      if (want("helper_ftp") && o.consoles[0]) {
        const ftp = await run("helper_ftp", TIMEOUTS.ftp, async () => {
          const r = await fetch(`${getEngineUrl()}/api/ps5/helper-log-ftp?addr=${encodeURIComponent(host)}`, {
            signal: AbortSignal.timeout(TIMEOUTS.ftp),
          });
          const body = (await r.json()) as { stderr?: string; stderr_old?: string; error?: string };
          if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
          return body;
        });
        if (ftp?.stderr) entries.push({ path: `${consoleDir(host)}/stderr.log`, text: ftp.stderr });
        if (ftp?.stderr_old) entries.push({ path: `${consoleDir(host)}/stderr_old.log`, text: ftp.stderr_old });
      } else if (!missing.some((m) => m.source === "helper_log" || m.source === "console_logs")) {
        missing.push({ source: "helper_log", reason: "the helper did not return its stderr.log" });
      }
    }
  }

  // Engine state: jobs, install sessions, install history.
  const engine = want("jobs")
    ? await run("jobs", TIMEOUTS.engine, () => collectEngineDiagnostics({ consoles: o.consoles, redact: false }))
    : null;

  // Logs the browser has to send; the desktop builder reads them from disk.
  const desktop = { engine_log: false, app_logs: false, crash_reports: false };
  if (o.platform === "desktop") {
    desktop.engine_log = want("engine_log");
    desktop.app_logs = want("app_log");
    desktop.crash_reports = want("crash_reports");
  } else {
    if (want("engine_log")) {
      const t = await run("engine_log", TIMEOUTS.engine, () => engineLogText());
      if (t !== null) entries.push({ path: "logs/engine.log", text: t });
    }
    if (want("app_log"))
      entries.push({ path: "logs/app.jsonl", text: appLogJsonl(currentAppLog(), Math.ceil((o.until - o.since) / 60_000)) });
    if (want("crash_reports"))
      missing.push({ source: "crash_reports", reason: "only the desktop app keeps crash reports" });
  }

  if (want("settings")) entries.push({ path: "settings.json", text: JSON.stringify(settingsSnapshot(), null, 2) });
  // Numbered: two images may share a name (the same file twice, or from two folders).
  o.images.forEach((img, i) =>
    entries.push({
      path: `screenshots/${String(i + 1).padStart(2, "0")}_${img.name.replace(/[^A-Za-z0-9._-]/g, "_")}`,
      base64: img.base64,
    }),
  );

  // Where the app runs, what it can decode, what the console has loaded.
  const system = want("system") ? await run("system", TIMEOUTS.probe, () => collectSystem()) : null;
  const media = want("media") ? await run("media", TIMEOUTS.probe, () => collectMedia()) : null;
  // The controllers as this device shows them, and what became of the PS5's controller effects.
  const controllers = want("controllers") ? await run("controllers", TIMEOUTS.probe, () => collectControllers()) : null;
  const payloads =
    want("payloads") && o.consoles[0]
      ? await run("payloads", TIMEOUTS.engine, () => collectPayloads(o.consoles[0]))
      : null;

  // A game that would not be removed: what the PS5's databases say of it (#1368).
  const titleRecords =
    want("console_logs") && o.consoles[0] ? await collectTitleRecords(o.consoles[0], o.form, TIMEOUTS.probe) : null;

  // Every log is capped, the newest part kept; what was cut is said in MISSING.txt.
  const truncated: string[] = [];
  for (const e of entries) {
    if (e.text === undefined || e.path.startsWith("timeline.") || e.path === "settings.json") continue;
    const { text, cut } = keepNewest(e.text, LOG_MAX_BYTES);
    if (cut > 0) {
      truncated.push(`${e.path}: kept the newest ${mib(text.length)} of ${mib(e.text.length)}`);
      e.text = text;
    }
  }

  const diagnostic = buildDiagnosticBundle({ appVersion: o.form.appVersion, redact: false, logLimit: 200 });
  if (o.platform === "desktop" && diagnostic.app_links) {
    // The shell's side of ps5upload:// links: the scheme's registration, what arrived.
    diagnostic.app_links.shell = await withTimeout(invoke<unknown>("open_links_status"), 2_000, "open_links_status").catch(
      (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }),
    );
  }
  const manifest = {
    schema: 2,
    kind: "ps5upload-bug-report",
    generated_at: new Date().toISOString(),
    form: { ...o.form, pinned: o.form.pinned },
    range: { since: o.since, until: o.until },
    categories: [...o.cats],
    sources: [...o.sources],
    dropped,
    // The levels in force while it was recorded: a report at info may lack debug detail.
    log_levels: levelsSummary(),
    system,
    media,
    controllers,
    remote_play_client: collectRpClientSessions(),
    // Each refused start: the code, the helper, seconds since the console last did not answer,
    // the saved console's id (#1016).
    remote_play_refusals: rpRefusals(),
    payloads,
    title_records: titleRecords,
    diagnostic,
    engine,
    ps5,
  };
  entries.unshift(
    { path: "README.txt", text: README },
    { path: "report.md", text: reportMarkdown(o.form, problemLines, [...envLines(manifest.log_levels, system, controllers), ...titleRecordsLine(titleRecords)]) },
    { path: "report.json", text: JSON.stringify(manifest, null, 2) },
  );
  const missingLines = [
    ...missing.map((m) => `${m.source}: ${m.reason}`),
    ...truncated.map((t) => `cut to fit: ${t}`),
  ];
  entries.push({
    path: "MISSING.txt",
    text: missingLines.length ? missingLines.join("\n") : "Nothing missing.",
  });

  return {
    entries,
    missing,
    filename: `ps5upload-report-${stamp(new Date())}.zip`,
    problemLines,
    desktop,
  };
}
