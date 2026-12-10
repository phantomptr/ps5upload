#!/usr/bin/env node
// The daily stats snapshot (.github/workflows/stats-snapshot.yml). It reads public numbers from
// GitHub and appends them to the `stats` branch, which the dashboard (site/stats/) reads:
//
//   node scripts/stats/snapshot.mjs --out <checkout of the stats branch> [--repo owner/name]
//
// What it collects, all of it public or counts only (no logins, names or addresses):
// - every release asset's download counter (all releases, paginated);
// - stars, forks, watchers, open issues and pull requests;
// - issues opened/closed (by label) and pull requests opened/merged since the last run;
// - workflow runs since the last run, by workflow and result;
// - the GHCR images' "Total downloads" (best effort: GitHub has no API for it, so it reads the
//   package page; when that fails the number is just left empty);
// - the website's page views, from our own hub's GET /site-stats (counts by page and referring
//   site; the hub keeps nothing per visitor). Its counters restart from 0 when the hub restarts,
//   which the delta notices (lib.mjs siteDelta);
// - repository traffic only when STATS_TRAFFIC_TOKEN is set (the workflow's own token cannot read
//   it). It is normally recorded from the owner's computer instead (traffic-local.sh).
//
// Files it writes in --out:
//   data/YYYY/MM/DD.json  the day's snapshot (only assets whose counter moved are listed)
//   daily.csv             one row per day: downloads per platform, update checks, repo numbers
//   adoption.csv          downloads so far of each release younger than 30 days, when it changes
//   traffic.csv, traffic-latest.json  repository traffic (traffic.mjs; only with the token)
//   summary.json          all-time totals, for the dashboard
//   state.json            the asset counters the next run measures from
//
// Tokens: GITHUB_TOKEN (any read token; works without one, but the anonymous rate limit is low)
// and the optional STATS_TRAFFIC_TOKEN. Neither is ever written anywhere or printed.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import {
  ADOPTION_COLUMNS,
  DAILY_COLUMNS,
  adoptionRows,
  appendCsv,
  assetCounts,
  ciActivity,
  computeDeltas,
  cumulativeTotals,
  dailyRow,
  dayOf,
  daysBetween,
  flattenReleases,
  issueActivity,
  lastAdoptionByTag,
  nextState,
  parseGhcrTotal,
  siteDelta,
  addSiteTotals,
  upsertCsv,
} from "./lib.mjs";
import { writeTraffic } from "./traffic.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const out = arg("--out");
const repo = arg("--repo", process.env.GITHUB_REPOSITORY || "phantomptr/ps5upload");
if (!out) {
  console.error("usage: snapshot.mjs --out <dir> [--repo owner/name]");
  process.exit(2);
}
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`bad --repo ${repo}`);

const API = "https://api.github.com";
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const trafficToken = process.env.STATS_TRAFFIC_TOKEN || "";
// The official hub (also ps5hub.phantomptr.com: the same hub, the same numbers).
const HUB = process.env.STATS_HUB_URL || "https://hub.phantomptr.com";

async function gh(url, { auth = token, raw = false } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ps5upload-stats-snapshot",
  };
  if (auth) headers.Authorization = `Bearer ${auth}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url.startsWith("http") ? url : `${API}${url}`, { headers });
    if (res.ok) return raw ? res : res.json();
    if (attempt < 3 && (res.status >= 500 || res.status === 429)) {
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }
    // The URL is ours and holds no secret; the body may help (rate limit, permissions).
    const body = (await res.text()).slice(0, 200);
    throw new Error(`GET ${url}: HTTP ${res.status} ${body}`);
  }
}

/** Every page of a list endpoint (Link: rel="next"). `pick` extracts the items of one page. */
async function ghAll(url, pick = (j) => j, max = 50) {
  const items = [];
  let next = url;
  for (let page = 0; next && page < max; page++) {
    const res = await gh(next, { raw: true });
    items.push(...pick(await res.json()));
    const link = res.headers.get("link") || "";
    next = link.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
  }
  return items;
}

const readText = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const readJson = (file) => {
  const t = readText(file);
  return t ? JSON.parse(t) : null;
};
const write = (rel, text) => {
  const file = path.join(out, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const json = (v) => `${JSON.stringify(v)}\n`;

async function searchCount(q) {
  const j = await gh(`/search/issues?q=${encodeURIComponent(q)}&per_page=1`);
  return j.total_count;
}

async function ghcrTotals() {
  const totals = {};
  for (const pkg of ["ps5upload-engine", "ps5upload-engine-webui"]) {
    try {
      const res = await fetch(`https://github.com/${repo}/pkgs/container/${pkg}`, {
        headers: { "User-Agent": "ps5upload-stats-snapshot" },
      });
      const n = res.ok ? parseGhcrTotal(await res.text()) : null;
      if (n === null) console.warn(`::warning::GHCR ${pkg}: no "Total downloads" on the package page (HTTP ${res.status}); left empty`);
      totals[pkg] = n;
    } catch (e) {
      console.warn(`::warning::GHCR ${pkg}: ${e.message}; left empty`);
      totals[pkg] = null;
    }
  }
  return totals;
}

/** The hub's website counters, or null (the hub is down, or answers something else). */
async function siteStats() {
  try {
    const ctl = AbortSignal.timeout(20_000);
    const res = await fetch(`${HUB}/site-stats`, { signal: ctl, headers: { "User-Agent": "ps5upload-stats-snapshot" } });
    const j = res.ok ? await res.json() : null;
    if (j && Number.isSafeInteger(j.started) && j.views && typeof j.views === "object") {
      return { started: j.started, views: j.views };
    }
    console.warn(`::warning::hub /site-stats: unexpected answer (HTTP ${res.status}); site views left empty`);
  } catch (e) {
    console.warn(`::warning::hub /site-stats: ${e.message}; site views left empty`);
  }
  return null;
}

async function traffic() {
  if (!trafficToken) return null;
  const t = (p) => gh(`/repos/${repo}/traffic/${p}`, { auth: trafficToken });
  try {
    const [views, clones, referrers, paths] = await Promise.all([
      t("views"),
      t("clones"),
      t("popular/referrers"),
      t("popular/paths"),
    ]);
    return {
      views,
      clones,
      // Sites and repository pages, with counts; no visitor details exist in this API.
      referrers: referrers.map((r) => ({ referrer: r.referrer, count: r.count, uniques: r.uniques })),
      paths: paths.map((p) => ({ path: p.path, count: p.count, uniques: p.uniques })),
    };
  } catch (e) {
    // Most likely the token expired or lacks the permission; the rest of the snapshot still counts.
    console.warn(`::warning::traffic skipped: ${e.message.replace(/\s+/g, " ").slice(0, 160)}`);
    return null;
  }
}

const now = new Date();
const at = now.toISOString();
const today = dayOf(now);

const prevState = readJson(path.join(out, "state.json"));
const releases = await ghAll(`/repos/${repo}/releases?per_page=100`);
const flat = flattenReleases(releases);
const counts = assetCounts(flat);
const site = await siteStats();
const state = nextState(prevState, today, at, counts, site);
const deltas = computeDeltas(state.base?.assets ?? null, flat);
const siteViews = siteDelta(state.base?.site ?? null, site);
// Hub not reachable today: keep measuring from the last reading that worked.
if (!site) state.current.site = state.base?.site ?? null;
// All-time site views, carried in state.json from the run the day is measured from, so a re-run
// on the same day does not add the day twice.
state.current.siteTotals = addSiteTotals(state.base?.siteTotals ?? null, siteViews);

// The activity window runs from the run the downloads are measured from (at most a week back),
// so issue, CI and download numbers cover the same stretch of time.
const weekAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
const from = state.base?.at && state.base.at > weekAgo ? state.base.at : dayAgo;

const [repoInfo, openIssues, openPrs, issueItems, runs, ghcr, trafficData] = await Promise.all([
  gh(`/repos/${repo}`),
  searchCount(`repo:${repo} is:issue is:open`),
  searchCount(`repo:${repo} is:pr is:open`),
  ghAll(`/repos/${repo}/issues?state=all&since=${encodeURIComponent(from)}&per_page=100`),
  ghAll(`/repos/${repo}/actions/runs?per_page=100&created=${encodeURIComponent(`>=${from}`)}`, (j) => j.workflow_runs, 10),
  ghcrTotals(),
  traffic(),
]);

const snap = {
  date: today,
  at,
  from,
  days: state.base ? Math.max(1, daysBetween(state.base.date, today)) : null,
  repo: {
    stars: repoInfo.stargazers_count,
    forks: repoInfo.forks_count,
    watchers: repoInfo.subscribers_count,
    open_issues: openIssues,
    open_prs: openPrs,
  },
  issues: issueActivity(issueItems, from, at),
  ci: ciActivity(runs),
  ghcr,
  site: siteViews,
  totals: cumulativeTotals(flat),
  deltas,
};

const [y, m, d] = today.split("-");
write(
  `data/${y}/${m}/${d}.json`,
  json({
    ...snap,
    deltas: deltas && { ...deltas, changed: undefined },
    changed_assets: deltas?.changed ?? null,
  }),
);

write("daily.csv", upsertCsv(readText(path.join(out, "daily.csv")), DAILY_COLUMNS, [dailyRow(snap)]));

const adoptionText = readText(path.join(out, "adoption.csv"));
write(
  "adoption.csv",
  appendCsv(
    adoptionText,
    ADOPTION_COLUMNS,
    adoptionRows(today, flat, lastAdoptionByTag(adoptionText, today), at),
    (r) => `${r.date} ${r.tag}`,
  ),
);

if (trafficData) writeTraffic(out, trafficData, at);

write(
  "summary.json",
  json({
    updated: at,
    repo,
    totals: snap.totals,
    repo_numbers: snap.repo,
    ghcr,
    releases: flat.slice(0, 30).map((r) => ({ tag: r.tag, published: r.published, prerelease: r.prerelease })),
    site: state.current.siteTotals,
  }),
);

write("state.json", json(state));

console.log(
  `stats ${today}: ${flat.length} releases, ${Object.keys(counts).length} assets, ` +
    (deltas ? `${deltas.downloads} downloads and ${deltas.updateChecks} update checks since ${state.base.date}` : "first snapshot (no deltas yet)") +
    `, site views ${siteViews ? siteViews.total : "not known"}` +
    `, traffic ${trafficData ? "recorded" : "skipped"}`,
);
