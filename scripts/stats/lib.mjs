// The pure part of the daily stats snapshot (scripts/stats/snapshot.mjs): sorting release assets
// into platforms, turning GitHub's running download totals into per-day numbers, and the small
// CSV files the dashboard (site/stats/) reads. No network or file access here, so all of it is
// unit-tested (lib.test.mjs).
//
// Everything it handles is already public: release download counters, stars, issue and CI
// counts. Nothing about a person (no logins, names or addresses) is ever kept.

/** Columns of daily.csv, in order. A new metric is added here; old rows simply leave it empty. */
export const PLATFORMS = ["windows", "mac", "linux", "android", "ios", "helper", "play", "engine", "unrar", "other"];

export const DAILY_COLUMNS = [
  "date",
  "days",
  "downloads",
  ...PLATFORMS,
  "update_checks",
  "altstore_checks",
  "stars",
  "forks",
  "watchers",
  "open_issues",
  "open_prs",
  "issues_opened",
  "issues_closed",
  "prs_opened",
  "prs_merged",
  "ci_runs",
  "ci_failed",
  "ghcr_engine",
  "ghcr_webui",
  "site_views",
];

export const TRAFFIC_COLUMNS = ["date", "views", "view_uniques", "clones", "clone_uniques"];
export const ADOPTION_COLUMNS = ["date", "tag", "age_days", "downloads"];

/** Releases younger than this get a row in adoption.csv (the curve flattens long before). */
export const ADOPTION_MAX_AGE_DAYS = 30;

/**
 * Which platform a release asset is for. "meta" is everything that is not a download a person
 * chose: the updater manifest (latest.json, fetched by every app's update check), the iPhone
 * source (altstore.json), LICENSE, signatures and checksums.
 */
export function classifyAsset(name) {
  const n = String(name).toLowerCase();
  if (n === "latest.json" || n === "altstore.json" || n === "license") return "meta";
  if (/\.(sig|sha256|sha512|asc|json|txt|yml|yaml|blockmap|md)$/.test(n) || n === "sha256sums") return "meta";
  if (n.startsWith("ps5upload-play-") || n.startsWith("play-for-")) return "play";
  if (n.startsWith("ps5upload-engine-")) return "engine";
  if (n.startsWith("ps5upload-unrar-")) return "unrar";
  if (/\.elf(\.gz)?$/.test(n)) return "helper";
  if (/\.(apk|aab)$/.test(n)) return "android";
  if (/\.ipa$/.test(n)) return "ios";
  if (/-win-|\.(exe|msi|msix)$/.test(n)) return "windows";
  if (/-mac-|-macos-|\.dmg$|\.app\.tar\.gz$/.test(n)) return "mac";
  if (/-linux-|\.(appimage|deb|rpm|flatpak)$/.test(n)) return "linux";
  return "other";
}

/** UTC calendar date (YYYY-MM-DD) of a Date or ISO string. */
export const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** Whole days from one ISO time/date to another (floored, never negative). */
export function daysBetween(from, to) {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 86_400_000) : 0;
}

/**
 * The releases API's list, reduced to what the snapshot needs. Drafts are skipped (their
 * counters are not public). Asset ids are strings so they can be object keys.
 */
export function flattenReleases(releases) {
  const out = [];
  for (const r of releases) {
    if (r.draft) continue;
    out.push({
      tag: r.tag_name,
      published: r.published_at || r.created_at,
      prerelease: !!r.prerelease,
      assets: (r.assets || []).map((a) => ({
        id: String(a.id),
        name: a.name,
        platform: classifyAsset(a.name),
        count: Number(a.download_count) || 0,
      })),
    });
  }
  return out;
}

/** { assetId: running download total } over every release. */
export function assetCounts(flat) {
  const counts = {};
  for (const r of flat) for (const a of r.assets) counts[a.id] = a.count;
  return counts;
}

/** All-time totals per platform (and meta), plus the grand total of real downloads. */
export function cumulativeTotals(flat) {
  const byPlatform = Object.fromEntries([...PLATFORMS, "meta"].map((p) => [p, 0]));
  let updateChecks = 0;
  for (const r of flat) {
    for (const a of r.assets) {
      byPlatform[a.platform] += a.count;
      if (a.name === "latest.json") updateChecks += a.count;
    }
  }
  const downloads = PLATFORMS.reduce((s, p) => s + byPlatform[p], 0);
  return { downloads, byPlatform, updateChecks };
}

/**
 * Downloads between two snapshots. `base` is the earlier { assetId: total } (null on the very
 * first run, when there is nothing to compare with, so every number is null). An asset that is
 * new since `base` counts in full; a counter that went down (an asset was replaced) counts 0.
 */
export function computeDeltas(base, flat) {
  if (!base) return null;
  const byPlatform = Object.fromEntries(PLATFORMS.map((p) => [p, 0]));
  const byRelease = {};
  const changed = [];
  let updateChecks = 0;
  let altstoreChecks = 0;
  for (const r of flat) {
    for (const a of r.assets) {
      const prev = base[a.id] ?? 0;
      const d = Math.max(0, a.count - prev);
      if (d === 0) continue;
      changed.push([r.tag, a.name, a.count, d]);
      if (a.name === "latest.json") updateChecks += d;
      else if (a.name === "altstore.json") altstoreChecks += d;
      if (a.platform === "meta") continue;
      byPlatform[a.platform] += d;
      byRelease[r.tag] = (byRelease[r.tag] ?? 0) + d;
    }
  }
  const downloads = PLATFORMS.reduce((s, p) => s + byPlatform[p], 0);
  return { downloads, byPlatform, byRelease, updateChecks, altstoreChecks, changed };
}

/** Real (non-meta) downloads of each release so far. */
export function releaseTotals(flat) {
  const out = {};
  for (const r of flat) out[r.tag] = r.assets.reduce((s, a) => s + (a.platform === "meta" ? 0 : a.count), 0);
  return out;
}

/**
 * New adoption.csv rows: each release younger than ADOPTION_MAX_AGE_DAYS whose total changed
 * since its last row (`lastByTag`, from the existing file), so a quiet release adds nothing.
 */
export function adoptionRows(date, flat, lastByTag, now) {
  const totals = releaseTotals(flat);
  const rows = [];
  for (const r of flat) {
    const age = daysBetween(r.published, now);
    if (Date.parse(r.published) > Date.parse(now) || age > ADOPTION_MAX_AGE_DAYS) continue;
    const total = totals[r.tag];
    if (lastByTag[r.tag] === total) continue;
    rows.push({ date, tag: r.tag, age_days: age, downloads: total });
  }
  return rows;
}

/**
 * The next state.json. It keeps two asset snapshots: `base` (the last run of an earlier day,
 * what today's numbers are measured from) and `current`. Running twice on one day replaces
 * `current` and keeps `base`, so a re-run never halves a day's numbers.
 */
export function nextState(prev, today, at, counts, site = null) {
  const current = { date: today, at, assets: counts, site };
  if (!prev?.current) return { version: 1, base: null, current };
  if (prev.current.date === today) return { version: 1, base: prev.base ?? null, current };
  return { version: 1, base: prev.current, current };
}

/** Issues and pull requests opened/closed inside [from, to), from the issues API's list. */
export function issueActivity(items, from, to) {
  const inWindow = (t) => t && t >= from && t < to;
  const opened = { total: 0, labels: {} };
  const closed = { total: 0, labels: {} };
  const prs = { opened: 0, closed: 0, merged: 0 };
  const bump = (bucket, labels) => {
    bucket.total++;
    for (const l of labels) bucket.labels[l] = (bucket.labels[l] ?? 0) + 1;
  };
  for (const it of items) {
    const labels = (it.labels || []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
    if (it.pull_request) {
      if (inWindow(it.created_at)) prs.opened++;
      if (inWindow(it.closed_at)) {
        if (it.pull_request.merged_at) prs.merged++;
        else prs.closed++;
      }
      continue;
    }
    if (inWindow(it.created_at)) bump(opened, labels);
    if (inWindow(it.closed_at)) bump(closed, labels);
  }
  return { opened, closed, prs };
}

/** Workflow runs grouped by workflow name, then by conclusion (or status while unfinished). */
export function ciActivity(runs) {
  const byWorkflow = {};
  let total = 0;
  let failed = 0;
  for (const run of runs) {
    const name = run.name || "unnamed";
    const result = run.conclusion || run.status || "unknown";
    byWorkflow[name] ??= {};
    byWorkflow[name][result] = (byWorkflow[name][result] ?? 0) + 1;
    total++;
    if (result === "failure" || result === "timed_out" || result === "startup_failure") failed++;
  }
  return { total, failed, byWorkflow };
}

/** "Total downloads" of a GHCR package page, or null when the markup is not what we expect. */
export function parseGhcrTotal(html) {
  const m = String(html).match(/Total downloads<\/span>\s*<h3[^>]*\btitle="(\d+)"/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Website page views between two readings of the hub's GET /site-stats ({ started, views:
 * { page: { source: n } } }). The hub keeps its counters in memory, so a restart (or a
 * scale-to-zero stop) starts them from 0 with a new `started`: then the whole current reading is
 * new, and the views between the last reading and the stop are missed (a lower bound; Fly's
 * Prometheus has them). Null when either reading is missing.
 */
export function siteDelta(base, cur) {
  if (!base || !cur || typeof cur.views !== "object") return null;
  const reset = base.started !== cur.started || siteTotal(cur) < siteTotal(base);
  const byPage = {};
  const bySource = {};
  let total = 0;
  for (const [page, sources] of Object.entries(cur.views ?? {})) {
    for (const [source, n] of Object.entries(sources ?? {})) {
      const prev = reset ? 0 : (base.views?.[page]?.[source] ?? 0);
      const d = Math.max(0, Number(n) - prev);
      if (!d) continue;
      byPage[page] = (byPage[page] ?? 0) + d;
      bySource[source] = (bySource[source] ?? 0) + d;
      total += d;
    }
  }
  return { total, byPage, bySource, reset };
}

function siteTotal(reading) {
  let t = 0;
  for (const sources of Object.values(reading?.views ?? {})) for (const n of Object.values(sources ?? {})) t += Number(n) || 0;
  return t;
}

/** Adds a day's site views to the running all-time totals kept in summary.json. */
export function addSiteTotals(totals, delta) {
  const out = { total: 0, byPage: {}, bySource: {}, ...(totals ?? {}) };
  if (!delta) return out;
  out.total += delta.total;
  out.byPage = { ...out.byPage };
  out.bySource = { ...out.bySource };
  for (const [k, n] of Object.entries(delta.byPage)) out.byPage[k] = (out.byPage[k] ?? 0) + n;
  for (const [k, n] of Object.entries(delta.bySource)) out.bySource[k] = (out.bySource[k] ?? 0) + n;
  return out;
}

// ---- CSV -------------------------------------------------------------------------------------

const cell = (v) => {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

/** Parses the simple CSV this module writes (quoted cells allowed, no embedded newlines). */
export function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return { columns: [], rows: [] };
  const split = (line) => {
    const out = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") {
        out.push(cur);
        cur = "";
      } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const columns = split(lines[0]);
  const rows = lines.slice(1).map((l) => {
    const cells = split(l);
    return Object.fromEntries(columns.map((c, i) => [c, cells[i] ?? ""]));
  });
  return { columns, rows };
}

export function toCsv(columns, rows) {
  return `${[columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\n")}\n`;
}

/**
 * Inserts or replaces rows by `key` (e.g. the date), keeps them sorted by key, and writes the
 * union of the wanted columns and any the file already had (so nothing is ever dropped).
 */
export function upsertCsv(text, wanted, newRows, key = "date") {
  const { columns, rows } = parseCsv(text ?? "");
  const cols = [...wanted, ...columns.filter((c) => !wanted.includes(c))];
  const byKey = new Map(rows.map((r) => [r[key], r]));
  for (const r of newRows) byKey.set(String(r[key]), { ...(byKey.get(String(r[key])) ?? {}), ...r });
  const sorted = [...byKey.values()].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
  return toCsv(cols, sorted);
}

/** Appends rows to an append-only CSV (adoption.csv), replacing any rows of the same date+tag. */
export function appendCsv(text, columns, newRows, keyOf) {
  const { rows } = parseCsv(text ?? "");
  const fresh = new Set(newRows.map(keyOf));
  const kept = rows.filter((r) => !fresh.has(keyOf(r)));
  return toCsv(columns, [...kept, ...newRows]);
}

/** The last value per tag in adoption.csv, as numbers. */
export function lastAdoptionByTag(text, today) {
  const out = {};
  for (const r of parseCsv(text ?? "").rows) {
    if (r.date === today) continue; // a re-run today recomputes today's rows
    out[r.tag] = Number(r.downloads);
  }
  return out;
}

/** One daily.csv row from a snapshot. Unknown values stay empty, never 0. */
export function dailyRow(snap) {
  const d = snap.deltas;
  const row = {
    date: snap.date,
    days: snap.days ?? "",
    downloads: d?.downloads ?? "",
    update_checks: d?.updateChecks ?? "",
    altstore_checks: d?.altstoreChecks ?? "",
    stars: snap.repo?.stars ?? "",
    forks: snap.repo?.forks ?? "",
    watchers: snap.repo?.watchers ?? "",
    open_issues: snap.repo?.open_issues ?? "",
    open_prs: snap.repo?.open_prs ?? "",
    issues_opened: snap.issues?.opened.total ?? "",
    issues_closed: snap.issues?.closed.total ?? "",
    prs_opened: snap.issues?.prs.opened ?? "",
    prs_merged: snap.issues?.prs.merged ?? "",
    ci_runs: snap.ci?.total ?? "",
    ci_failed: snap.ci?.failed ?? "",
    ghcr_engine: snap.ghcr?.["ps5upload-engine"] ?? "",
    ghcr_webui: snap.ghcr?.["ps5upload-engine-webui"] ?? "",
    site_views: snap.site?.total ?? "",
  };
  for (const p of PLATFORMS) row[p] = d ? d.byPlatform[p] : "";
  return row;
}

/** traffic.csv rows from the traffic API's per-day views and clones (the last 14 days). */
export function trafficRows(views, clones) {
  const rows = new Map();
  const get = (t) => {
    const date = dayOf(t);
    if (!rows.has(date)) rows.set(date, { date });
    return rows.get(date);
  };
  for (const v of views?.views ?? []) Object.assign(get(v.timestamp), { views: v.count, view_uniques: v.uniques });
  for (const c of clones?.clones ?? []) Object.assign(get(c.timestamp), { clones: c.count, clone_uniques: c.uniques });
  return [...rows.values()];
}
