import assert from "node:assert/strict";
import test from "node:test";
import {
  ADOPTION_COLUMNS,
  DAILY_COLUMNS,
  adoptionRows,
  appendCsv,
  assetCounts,
  ciActivity,
  classifyAsset,
  computeDeltas,
  cumulativeTotals,
  dailyRow,
  flattenReleases,
  issueActivity,
  lastAdoptionByTag,
  nextState,
  parseCsv,
  parseGhcrTotal,
  trafficRows,
  upsertCsv,
  siteDelta,
  addSiteTotals,
} from "./lib.mjs";

test("classifies every asset name a release has shipped", () => {
  const cases = {
    "PS5Upload-13.1.2-win-x64-setup.exe": "windows",
    "PS5Upload-13.1.2-win-arm64.zip": "windows",
    "PS5Upload-13.1.2-mac-arm64.dmg": "mac",
    "PS5Upload-13.1.2-mac-x64.dmg": "mac",
    "PS5Upload-13.1.2-linux-x64.AppImage": "linux",
    "PS5Upload-13.1.2-linux-arm64.deb": "linux",
    "PS5Upload-13.1.2-linux-x64.rpm": "linux",
    "PS5Upload-13.1.2-linux-arm64.zip": "linux",
    "PS5Upload-13.1.2-android.apk": "android",
    "PS5Upload-13.1.2-android-armv7.apk": "android",
    "PS5Upload-13.1.2-ios-unsigned.ipa": "ios",
    "ps5upload-13.1.2.elf": "helper",
    "ps5upload-installer.elf.gz": "helper",
    "PS5Upload-Play-PS5-FAKE99261-13.1.2.pkg": "play",
    "Play-for-PS4-FAKE99262-14.0.9.pkg": "play",
    "PS5Upload-Play-FAKE99261-13.1.2.zip": "play",
    "ps5upload-engine-13.1.2-windows-x64.exe": "engine",
    "ps5upload-engine-13.1.2-linux-arm64": "engine",
    "ps5upload-engine-13.1.2-macos-arm64": "engine",
    "ps5upload-unrar-13.1.2-windows-arm64.exe": "unrar",
    "ps5upload-unrar-13.1.2-linux-x64": "unrar",
    "latest.json": "meta",
    "altstore.json": "meta",
    LICENSE: "meta",
    "PS5Upload-13.1.2-win-x64-setup.exe.sig": "meta",
    "something-else.bin": "other",
  };
  for (const [name, platform] of Object.entries(cases)) assert.equal(classifyAsset(name), platform, name);
});

const release = (tag, published, assets, extra = {}) => ({
  tag_name: tag,
  published_at: published,
  draft: false,
  prerelease: false,
  assets: assets.map(([id, name, n]) => ({ id, name, download_count: n })),
  ...extra,
});

const day1 = [
  release("v2.0.0", "2026-12-01T10:00:00Z", [
    [10, "PS5Upload-2.0.0-win-x64-setup.exe", 100],
    [11, "PS5Upload-2.0.0-mac-arm64.dmg", 50],
    [12, "latest.json", 1000],
    [13, "ps5upload-2.0.0.elf", 20],
  ]),
  release("v1.0.0", "2026-10-01T10:00:00Z", [
    [1, "PS5Upload-1.0.0-win-x64-setup.exe", 500],
    [2, "latest.json", 9000],
  ]),
  release("v3.0.0-draft", "2026-12-02T10:00:00Z", [[99, "PS5Upload-3.0.0-win-x64-setup.exe", 0]], { draft: true }),
];

test("drafts are skipped and totals split real downloads from update checks", () => {
  const flat = flattenReleases(day1);
  assert.deepEqual(flat.map((r) => r.tag), ["v2.0.0", "v1.0.0"]);
  const t = cumulativeTotals(flat);
  assert.equal(t.downloads, 670);
  assert.equal(t.updateChecks, 10000);
  assert.equal(t.byPlatform.windows, 600);
  assert.equal(t.byPlatform.meta, 10000);
});

test("deltas per platform, update checks, new assets in full, a reset counter as 0", () => {
  const base = assetCounts(flattenReleases(day1));
  const day2 = structuredClone(day1);
  day2[0].assets[0].download_count = 130; // +30 windows
  day2[0].assets[2].download_count = 1400; // +400 update checks
  day2[0].assets.push({ id: 14, name: "PS5Upload-2.0.0-android.apk", download_count: 7 }); // new asset
  day2[1].assets[0].download_count = 400; // replaced asset: went down
  const d = computeDeltas(base, flattenReleases(day2));
  assert.equal(d.downloads, 37);
  assert.equal(d.byPlatform.windows, 30);
  assert.equal(d.byPlatform.android, 7);
  assert.equal(d.byPlatform.mac, 0);
  assert.equal(d.updateChecks, 400);
  assert.deepEqual(d.byRelease, { "v2.0.0": 37 });
  assert.equal(d.changed.length, 3);
  assert.equal(computeDeltas(null, flattenReleases(day2)), null, "first run has no deltas");
});

test("a second run on the same day keeps measuring from the earlier day", () => {
  const s1 = nextState(null, "2026-12-01", "2026-12-01T00:40:00Z", { 1: 5 });
  assert.equal(s1.base, null);
  const s2 = nextState(s1, "2026-12-02", "2026-12-02T00:40:00Z", { 1: 9 });
  assert.deepEqual(s2.base.assets, { 1: 5 });
  const s3 = nextState(s2, "2026-12-02", "2026-12-02T09:00:00Z", { 1: 12 });
  assert.deepEqual(s3.base.assets, { 1: 5 }, "same-day re-run keeps the base");
  assert.deepEqual(s3.current.assets, { 1: 12 });
});

test("adoption rows: young releases only, and only when the total moved", () => {
  const flat = flattenReleases(day1);
  const now = "2026-12-04T00:40:00Z";
  let rows = adoptionRows("2026-12-04", flat, {}, now);
  assert.deepEqual(rows, [{ date: "2026-12-04", tag: "v2.0.0", age_days: 2, downloads: 170 }], "v1.0.0 is 63 days old");
  rows = adoptionRows("2026-12-05", flat, { "v2.0.0": 170 }, "2026-12-05T00:40:00Z");
  assert.deepEqual(rows, [], "unchanged total adds nothing");
  rows = adoptionRows("2026-12-05", flat, { "v2.0.0": 160 }, "2026-12-05T00:40:00Z");
  assert.deepEqual(rows.map((r) => [r.tag, r.age_days]), [["v2.0.0", 3]]);
  rows = adoptionRows("2027-01-05", flat, {}, "2027-01-05T00:40:00Z");
  assert.deepEqual(rows, [], "a release older than 30 days stops");
});

test("adoption.csv: a same-day re-run replaces its own rows", () => {
  let text = appendCsv(null, ADOPTION_COLUMNS, [{ date: "2026-12-03", tag: "v2", age_days: 1, downloads: 10 }], (r) => `${r.date} ${r.tag}`);
  text = appendCsv(text, ADOPTION_COLUMNS, [{ date: "2026-12-04", tag: "v2", age_days: 2, downloads: 15 }], (r) => `${r.date} ${r.tag}`);
  text = appendCsv(text, ADOPTION_COLUMNS, [{ date: "2026-12-04", tag: "v2", age_days: 2, downloads: 18 }], (r) => `${r.date} ${r.tag}`);
  assert.equal(text, "date,tag,age_days,downloads\n2026-12-03,v2,1,10\n2026-12-04,v2,2,18\n");
  assert.deepEqual(lastAdoptionByTag(text, "2026-12-04"), { v2: 10 });
});

test("issue and PR activity inside the window, by label", () => {
  const from = "2026-12-03T00:00:00Z";
  const to = "2026-12-04T00:00:00Z";
  const items = [
    { created_at: "2026-12-03T05:00:00Z", closed_at: null, labels: [{ name: "bug" }] },
    { created_at: "2026-12-01T05:00:00Z", closed_at: "2026-12-03T06:00:00Z", labels: [{ name: "bug" }, { name: "windows" }] },
    { created_at: "2026-12-02T05:00:00Z", closed_at: null, labels: [] }, // only updated in the window
    { created_at: "2026-12-03T07:00:00Z", closed_at: "2026-12-03T09:00:00Z", labels: [], pull_request: { merged_at: "2026-12-03T09:00:00Z" } },
    { created_at: "2026-12-01T07:00:00Z", closed_at: "2026-12-03T09:00:00Z", labels: [], pull_request: { merged_at: null } },
  ];
  const a = issueActivity(items, from, to);
  assert.deepEqual(a.opened, { total: 1, labels: { bug: 1 } });
  assert.deepEqual(a.closed, { total: 1, labels: { bug: 1, windows: 1 } });
  assert.deepEqual(a.prs, { opened: 1, closed: 1, merged: 1 });
});

test("CI runs by workflow and result", () => {
  const c = ciActivity([
    { name: "engine-ci", conclusion: "success" },
    { name: "engine-ci", conclusion: "failure" },
    { name: "pages", conclusion: null, status: "in_progress" },
  ]);
  assert.equal(c.total, 3);
  assert.equal(c.failed, 1);
  assert.deepEqual(c.byWorkflow, { "engine-ci": { success: 1, failure: 1 }, pages: { in_progress: 1 } });
});

test("GHCR total from the package page, null when the markup changes", () => {
  const html = `<span class="d-block color-fg-muted text-small tmp-mb-1">Total downloads</span>\n            <h3 title="24380">24.4K</h3>`;
  assert.equal(parseGhcrTotal(html), 24380);
  assert.equal(parseGhcrTotal("<h3>24.4K</h3>"), null);
});

test("daily.csv: upsert by date, keeps columns it does not know, unknown values stay empty", () => {
  const snap = { date: "2026-12-04", days: null, deltas: null, repo: { stars: 5 }, issues: null, ci: null, ghcr: null };
  const row = dailyRow(snap);
  assert.equal(row.downloads, "");
  assert.equal(row.windows, "");
  assert.equal(row.stars, 5);
  let text = upsertCsv("date,legacy\n2026-12-03,7\n", DAILY_COLUMNS, [row]);
  text = upsertCsv(text, DAILY_COLUMNS, [{ ...row, stars: 6 }]);
  const { columns, rows } = parseCsv(text);
  assert.equal(columns.at(-1), "legacy");
  assert.deepEqual(rows.map((r) => [r.date, r.stars, r.legacy]), [["2026-12-03", "", "7"], ["2026-12-04", "6", ""]]);
});

test("CSV quoting round-trips", () => {
  const text = upsertCsv(null, ["date", "name"], [{ date: "d", name: 'a, "b"' }]);
  assert.equal(parseCsv(text).rows[0].name, 'a, "b"');
});

test("traffic rows merge views and clones per day", () => {
  const rows = trafficRows(
    { views: [{ timestamp: "2026-12-03T00:00:00Z", count: 40, uniques: 9 }] },
    { clones: [{ timestamp: "2026-12-03T00:00:00Z", count: 4, uniques: 2 }, { timestamp: "2026-12-04T00:00:00Z", count: 1, uniques: 1 }] },
  );
  assert.deepEqual(rows, [
    { date: "2026-12-03", views: 40, view_uniques: 9, clones: 4, clone_uniques: 2 },
    { date: "2026-12-04", clones: 1, clone_uniques: 1 },
  ]);
});

test("site views: deltas while the hub runs, the whole reading after a restart", () => {
  const a = { started: 100, views: { "/": { google: 5, direct: 2 } } };
  const b = { started: 100, views: { "/": { google: 9, direct: 2 }, "/faq/": { reddit: 1 } } };
  assert.deepEqual(siteDelta(a, b), { total: 5, byPage: { "/": 4, "/faq/": 1 }, bySource: { google: 4, reddit: 1 }, reset: false });
  const restarted = { started: 200, views: { "/": { google: 3 } } };
  assert.deepEqual(siteDelta(b, restarted), { total: 3, byPage: { "/": 3 }, bySource: { google: 3 }, reset: true });
  const sameStartButLower = { started: 100, views: { "/": { google: 1 } } };
  assert.equal(siteDelta(b, sameStartButLower).reset, true);
  assert.equal(siteDelta(null, b), null);
  assert.equal(siteDelta(a, null), null);
  const totals = addSiteTotals(addSiteTotals(null, siteDelta(a, b)), siteDelta(b, restarted));
  assert.deepEqual(totals, { total: 8, byPage: { "/": 7, "/faq/": 1 }, bySource: { google: 7, reddit: 1 } });
});
