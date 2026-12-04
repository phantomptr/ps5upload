#!/usr/bin/env node
// Repository traffic (views, clones, referrers, popular paths) into a checkout of the `stats`
// branch. GitHub keeps only the last 14 days and only people with push access can read it, so
// it is recorded from the owner's own computer (traffic-local.sh, which fetches it with the
// signed-in `gh`) or, if the owner ever sets STATS_TRAFFIC_TOKEN, by the snapshot workflow.
//
//   node scripts/stats/traffic.mjs --out <stats checkout> --dir <folder with views.json,
//        clones.json, referrers.json and paths.json from the traffic API>
//
// Rows are merged by date, newest answer wins, so running it daily, twice a day or after a
// few missed days all give the same file. The API has counts and site names only, no visitor.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TRAFFIC_COLUMNS, trafficRows, upsertCsv } from "./lib.mjs";

/** Writes traffic.csv (merged by date) and traffic-latest.json (referrers and paths). */
export function writeTraffic(out, { views, clones, referrers, paths }, at = new Date().toISOString()) {
  mkdirSync(out, { recursive: true });
  const csv = path.join(out, "traffic.csv");
  const old = existsSync(csv) ? readFileSync(csv, "utf8") : null;
  writeFileSync(csv, upsertCsv(old, TRAFFIC_COLUMNS, trafficRows(views, clones)));
  const latest = {
    updated: at,
    // Sites and repository pages with counts: what the API gives, nothing about a visitor.
    referrers: (referrers ?? []).map((r) => ({ referrer: String(r.referrer), count: r.count, uniques: r.uniques })),
    paths: (paths ?? []).map((p) => ({ path: String(p.path), count: p.count, uniques: p.uniques })),
  };
  writeFileSync(path.join(out, "traffic-latest.json"), `${JSON.stringify(latest)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const arg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const out = arg("--out");
  const dir = arg("--dir");
  if (!out || !dir) {
    console.error("usage: traffic.mjs --out <stats checkout> --dir <api answers>");
    process.exit(2);
  }
  const read = (name) => JSON.parse(readFileSync(path.join(dir, `${name}.json`), "utf8"));
  const data = { views: read("views"), clones: read("clones"), referrers: read("referrers"), paths: read("paths") };
  if (!Array.isArray(data.views?.views) || !Array.isArray(data.clones?.clones)) {
    console.error("traffic.mjs: the API answers are not what was expected; nothing written");
    process.exit(1);
  }
  writeTraffic(out, data);
  console.log(`traffic: ${data.views.views.length} days of views, ${data.referrers.length} referrers`);
}
