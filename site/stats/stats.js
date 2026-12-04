// The stats page: reads the `stats` branch (scripts/stats/snapshot.mjs writes it) and draws
// plain SVG charts. No libraries, no third parties. On localhost it reads ./_data/ instead, for
// trying it out with a local copy of the branch.
"use strict";

const LOCAL = location.hostname === "localhost" || location.hostname === "127.0.0.1";
const BASE = LOCAL ? "./_data/" : "https://raw.githubusercontent.com/phantomptr/ps5upload/stats/";
const SVGNS = "http://www.w3.org/2000/svg";
const DAY = 86400000;
const nf = new Intl.NumberFormat("en");

// Platforms folded to six series (the categorical palette's validated size); the table has all.
const PLATFORM_SERIES = [
  { name: "Windows", keys: ["windows"] },
  { name: "Mac", keys: ["mac"] },
  { name: "Linux", keys: ["linux"] },
  { name: "Android", keys: ["android"] },
  { name: "iPhone", keys: ["ios"] },
  { name: "PS5 and other", keys: ["helper", "play", "engine", "unrar", "other"] },
];

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const split = (l) => {
    const out = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      if (q) {
        if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
      } else if (c === '"') q = true;
      else if (c === ",") { out.push(cur); cur = ""; } else cur += c;
    }
    out.push(cur);
    return out;
  };
  const cols = split(lines[0]);
  return lines.slice(1).map((l) => {
    const cells = split(l);
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? ""]));
  });
}

const num = (v) => (v === "" || v === undefined || v === null ? null : Number(v));

async function get(name, kind) {
  try {
    const res = await fetch(BASE + name, { cache: "no-cache", credentials: "omit" });
    if (!res.ok) return null;
    return kind === "json" ? await res.json() : parseCsv(await res.text());
  } catch {
    return null;
  }
}

function el(tag, attrs = {}, parent) {
  const isSvg = ["svg", "g", "line", "rect", "path", "text", "circle"].includes(tag);
  const e = isSvg ? document.createElementNS(SVGNS, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "text") e.textContent = v;
    else e.setAttribute(k, v);
  }
  if (parent) parent.appendChild(e);
  return e;
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const short = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${+(n / 1e3).toFixed(1)}k` : nf.format(n));
const dateFmt = (t) => new Date(t).toISOString().slice(0, 10);
const tip = document.getElementById("tip");

function showTip(evt, title, rows) {
  tip.replaceChildren(el("b", { text: title }));
  for (const [k, v] of rows) {
    const d = el("div", {}, tip);
    el("span", { text: k }, d);
    el("span", { text: v }, d);
  }
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = evt.clientX + 14;
  if (x + r.width > innerWidth - 8) x = evt.clientX - r.width - 14;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, evt.clientY - r.height - 10)}px`;
}
const hideTip = () => { tip.hidden = true; };

/**
 * One chart. `x` is an ascending list of numbers (times, or days since release), `series` a
 * list of { name, values } in palette order. kind "stack" draws stacked bars, "line" lines.
 */
function chart(container, { x, series, kind = "line", xFmt = dateFmt, xLabel = "Date" }) {
  container.replaceChildren();
  const present = series.filter((s) => s.values.some((v) => v !== null));
  if (!x.length || !present.length) {
    el("div", { class: "empty", text: "No data yet for this range." }, container);
    return;
  }
  if (series.length > 1) {
    const lg = el("div", { class: "legend" }, container);
    series.forEach((s, i) => {
      const item = el("span", {}, lg);
      el("i", { class: `f${i + 1}` }, item);
      item.append(s.name);
    });
  }
  // Drawn at the container's own width, so the axis text stays readable on a phone.
  const W = Math.max(300, Math.round(container.clientWidth || 960));
  const H = W < 600 ? 200 : 240;
  const L = 44, R = 10, T = 10, B = 26;
  const pw = W - L - R, ph = H - T - B;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": series.map((s) => s.name).join(", ") }, container);
  const x0 = x[0], x1 = x[x.length - 1];
  const span = x1 - x0 || 1;
  const step = x.length > 1 ? Math.min(...x.slice(1).map((v, i) => v - x[i])) : span;
  const pad = kind === "stack" ? step / 2 : 0;
  const sx = (v) => L + ((v - x0 + pad) / (span + 2 * pad || 1)) * pw;
  const totals = x.map((_, i) => series.reduce((s, ser) => s + (ser.values[i] ?? 0), 0));
  const maxV = kind === "stack" ? Math.max(...totals) : Math.max(...series.flatMap((s) => s.values.filter((v) => v !== null)));
  const ymax = niceMax(maxV);
  const sy = (v) => T + ph - (v / ymax) * ph;

  for (let k = 0; k <= 4; k++) {
    const v = (ymax / 4) * k;
    el("line", { class: "grid", x1: L, x2: W - R, y1: sy(v), y2: sy(v) }, svg);
    el("text", { class: "axis", x: L - 6, y: sy(v) + 4, "text-anchor": "end", text: short(v) }, svg);
  }
  const ticks = Math.min(W < 600 ? 3 : 6, x.length);
  for (let k = 0; k < ticks; k++) {
    const i = Math.round((k / Math.max(1, ticks - 1)) * (x.length - 1));
    el("text", { class: "axis", x: sx(x[i]), y: H - 6, "text-anchor": k === 0 ? "start" : k === ticks - 1 ? "end" : "middle", text: xFmt(x[i]) }, svg);
  }

  if (kind === "stack") {
    const bw = Math.max(1, (pw / ((span + 2 * pad) / step)) * 0.8);
    x.forEach((xv, i) => {
      let acc = 0;
      series.forEach((s, si) => {
        const v = s.values[i] ?? 0;
        if (!v) return;
        const y1 = sy(acc + v), y0 = sy(acc);
        el("rect", { class: `bar f${si + 1}`, x: sx(xv) - bw / 2, y: y1, width: bw, height: Math.max(0.5, y0 - y1), rx: Math.min(2, bw / 3) }, svg);
        acc += v;
      });
    });
  } else {
    series.forEach((s, si) => {
      let d = "";
      let pen = false;
      s.values.forEach((v, i) => {
        if (v === null) { pen = false; return; }
        d += `${pen ? "L" : "M"}${sx(x[i]).toFixed(1)},${sy(v).toFixed(1)}`;
        pen = true;
      });
      el("path", { class: `line k${si + 1}`, d }, svg);
      const pts = s.values.filter((v) => v !== null).length;
      if (pts <= 3) s.values.forEach((v, i) => v !== null && el("circle", { class: `dot f${si + 1}`, cx: sx(x[i]), cy: sy(v), r: 4 }, svg));
    });
  }

  const cross = el("line", { class: "cross", y1: T, y2: T + ph, x1: L, x2: L, visibility: "hidden" }, svg);
  const hit = el("rect", { class: "hit", x: L, y: T, width: pw, height: ph }, svg);
  const nearest = (evt) => {
    const box = svg.getBoundingClientRect();
    const px = ((evt.clientX - box.left) / box.width) * W;
    let best = 0;
    x.forEach((xv, i) => { if (Math.abs(sx(xv) - px) < Math.abs(sx(x[best]) - px)) best = i; });
    return best;
  };
  hit.addEventListener("pointermove", (evt) => {
    const i = nearest(evt);
    cross.setAttribute("x1", sx(x[i]));
    cross.setAttribute("x2", sx(x[i]));
    cross.setAttribute("visibility", "visible");
    const rows = series.map((s) => [s.name, s.values[i] === null ? "–" : nf.format(s.values[i])]);
    if (kind === "stack" && series.length > 1) rows.push(["Total", nf.format(totals[i])]);
    showTip(evt, xFmt(x[i]), rows);
  });
  hit.addEventListener("pointerleave", () => { cross.setAttribute("visibility", "hidden"); hideTip(); });

  // The same numbers as a table (for screen readers, and colors that are hard to tell apart).
  const det = el("details", {}, container);
  el("summary", { text: "Table" }, det);
  const wrap = el("div", { class: "tablewrap" }, det);
  const table = el("table", {}, wrap);
  const hr = el("tr", {}, el("thead", {}, table));
  el("th", { text: xLabel }, hr);
  for (const s of series) el("th", { text: s.name }, hr);
  const tb = el("tbody", {}, table);
  for (let i = x.length - 1; i >= 0; i--) {
    const tr = el("tr", {}, tb);
    el("td", { text: xFmt(x[i]) }, tr);
    for (const s of series) el("td", { text: s.values[i] === null ? "–" : nf.format(s.values[i]) }, tr);
  }
}

function smallTable(container, title, rows, headers) {
  container.replaceChildren();
  if (!rows.length) return;
  const det = el("details", {}, container);
  el("summary", { text: title }, det);
  const table = el("table", {}, el("div", { class: "tablewrap" }, det));
  const hr = el("tr", {}, el("thead", {}, table));
  for (const h of headers) el("th", { text: h }, hr);
  const tb = el("tbody", {}, table);
  for (const r of rows) {
    const tr = el("tr", {}, tb);
    for (const c of r) el("td", { text: typeof c === "number" ? nf.format(c) : String(c) }, tr);
  }
}

const data = { daily: [], adoption: [], traffic: [], summary: null, trafficLatest: null };

function inRange(rows, days) {
  if (!days) return rows;
  const from = Date.now() - days * DAY;
  return rows.filter((r) => Date.parse(r.date) >= from);
}

function sumLast(rows, key, days) {
  const from = Date.now() - days * DAY;
  let s = 0, any = false;
  for (const r of rows) {
    const v = num(r[key]);
    if (v !== null && Date.parse(r.date) >= from) { s += v; any = true; }
  }
  return any ? s : null;
}

function lastValue(rows, key) {
  for (let i = rows.length - 1; i >= 0; i--) { const v = num(rows[i][key]); if (v !== null) return v; }
  return null;
}

function tiles() {
  const t = document.getElementById("tiles");
  t.replaceChildren();
  const d = data.daily;
  const items = [
    ["Downloads, last 7 days", sumLast(d, "downloads", 7)],
    ["Update checks, last 7 days", sumLast(d, "update_checks", 7)],
    ["Website views, last 7 days", sumLast(d, "site_views", 7)],
    ["Downloads, all time", data.summary?.totals?.downloads ?? null],
    ["Stars", lastValue(d, "stars")],
  ];
  for (const [k, v] of items) {
    const tile = el("div", { class: "tile" }, t);
    el("div", { class: "v", text: v === null ? "–" : nf.format(v) }, tile);
    el("div", { class: "k", text: k }, tile);
  }
}

function render(days) {
  const d = inRange(data.daily, days);
  const x = d.map((r) => Date.parse(r.date));
  const col = (key) => d.map((r) => num(r[key]));

  chart(document.getElementById("c-downloads"), {
    x,
    kind: "stack",
    series: PLATFORM_SERIES.map((p) => ({
      name: p.name,
      values: d.map((r) => {
        const vs = p.keys.map((k) => num(r[k]));
        return vs.every((v) => v === null) ? null : vs.reduce((a, b) => a + (b ?? 0), 0);
      }),
    })),
  });
  chart(document.getElementById("c-updates"), { x, series: [{ name: "Update checks", values: col("update_checks") }] });
  chart(document.getElementById("c-site"), { x, kind: "stack", series: [{ name: "Page views", values: col("site_views") }] });
  chart(document.getElementById("c-issues"), {
    x,
    series: [
      { name: "Opened", values: col("issues_opened") },
      { name: "Closed", values: col("issues_closed") },
    ],
  });
  chart(document.getElementById("c-stars"), { x, series: [{ name: "Stars", values: col("stars") }] });
  chart(document.getElementById("c-ghcr"), {
    x,
    series: [
      { name: "ps5upload-engine", values: col("ghcr_engine") },
      { name: "ps5upload-engine-webui", values: col("ghcr_webui") },
    ],
  });

  const tr = inRange(data.traffic, days);
  chart(document.getElementById("c-traffic"), {
    x: tr.map((r) => Date.parse(r.date)),
    series: [
      { name: "Views", values: tr.map((r) => num(r.views)) },
      { name: "Unique visitors", values: tr.map((r) => num(r.view_uniques)) },
    ],
  });

  // Adoption: the five newest releases that have rows, downloads against days since release.
  const newest = [];
  for (const r of data.summary?.releases ?? []) {
    if (newest.length === 5) break;
    if (data.adoption.some((a) => a.tag === r.tag)) newest.push(r.tag);
  }
  const ages = [...new Set(data.adoption.filter((a) => newest.includes(a.tag)).map((a) => Number(a.age_days)))].sort((a, b) => a - b);
  chart(document.getElementById("c-adoption"), {
    x: ages,
    xFmt: (v) => `day ${v}`,
    xLabel: "Days since release",
    series: newest.map((tag) => ({
      name: tag,
      values: ages.map((age) => {
        const hits = data.adoption.filter((a) => a.tag === tag && Number(a.age_days) === age);
        return hits.length ? Number(hits[hits.length - 1].downloads) : null;
      }),
    })),
  });
}

function staticTables() {
  const site = data.summary?.site;
  smallTable(
    document.getElementById("t-sources"),
    "Where website visitors came from (all time)",
    Object.entries(site?.bySource ?? {}).sort((a, b) => b[1] - a[1]),
    ["Source", "Views"],
  );
  const tl = data.trafficLatest;
  smallTable(
    document.getElementById("t-referrers"),
    `Top referrers to the repository, last 14 days${tl?.updated ? ` (as of ${tl.updated.slice(0, 10)})` : ""}`,
    (tl?.referrers ?? []).map((r) => [r.referrer, r.count, r.uniques]),
    ["Site", "Views", "Unique"],
  );
}

async function main() {
  const [daily, adoption, traffic, summary, trafficLatest] = await Promise.all([
    get("daily.csv"),
    get("adoption.csv"),
    get("traffic.csv"),
    get("summary.json", "json"),
    get("traffic-latest.json", "json"),
  ]);
  const status = document.getElementById("status");
  if (!daily) {
    status.textContent = "The stats data could not be loaded (the first snapshot may not have run yet).";
    return;
  }
  Object.assign(data, { daily, adoption: adoption ?? [], traffic: traffic ?? [], summary, trafficLatest });
  status.hidden = true;
  if (summary?.updated) document.getElementById("updated").textContent = `Last updated ${summary.updated.slice(0, 16).replace("T", " ")} UTC.`;
  tiles();
  staticTables();
  let days = 90;
  render(days);
  let lastWidth = innerWidth;
  addEventListener("resize", () => {
    if (Math.abs(innerWidth - lastWidth) < 40) return;
    lastWidth = innerWidth;
    render(days);
  });
  for (const b of document.querySelectorAll(".range button")) {
    b.addEventListener("click", () => {
      days = Number(b.dataset.days);
      for (const o of document.querySelectorAll(".range button")) o.setAttribute("aria-pressed", String(o === b));
      render(days);
    });
  }
}

main();
