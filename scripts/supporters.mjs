#!/usr/bin/env node
// The Thanks & Support page's list (the app, the website and README) from a Ko-fi
// transactions export. Run it on your own computer:
//
//   node scripts/supporters.mjs ~/Downloads/Transaction_All.csv
//
// The export never goes into the repository (.gitignore keeps Ko-fi exports out). What is
// written holds only the supporters' display names, A to Z: no amount, no ranking, email, message,
// date, country or transaction id. Tips under Ko-fi's anonymous names ("Ko-fi Supporter", "Supporter", none) are only
// counted. Your own test shop orders (from PhantomPtr) are left out.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "client/src/data/supporters.json");
const SITE_OUT = join(ROOT, "site/supporters.json");
const README = join(ROOT, "README.md");
const OWNER = "phantomptr";
const ANONYMOUS = new Set(["", "ko-fi supporter", "supporter", "someone", "anonymous"]);
/** RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim()));
}

const path = process.argv[2];
if (!path) {
  console.error("usage: node scripts/supporters.mjs <Ko-fi Transaction_All.csv>");
  process.exit(2);
}
/** Names that are an obscene joke: counted, not printed (sha256 of the lower-case name). */
const UNPRINTABLE = new Set(["11daa03b4f1d5b2f7005d1c4ca520b79382b9b5bd21826134875620a4995bad9"]);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const byName = (a, b) => a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : 1);
const [header, ...data] = parseCsv(readFileSync(path, "utf8").replace(/^﻿/, ""));
const col = (name) => {
  const i = header.indexOf(name);
  if (i < 0) throw new Error(`the export has no "${name}" column`);
  return i;
};
const FROM = col("From");
const RECEIVED = col("Received");
const TYPE = col("TransactionType");

const people = new Set();
let anonymous = 0;
for (const r of data) {
  const from = (r[FROM] ?? "").trim();
  const amount = Number.parseFloat(r[RECEIVED] ?? "") || 0;
  const type = (r[TYPE] ?? "").toLowerCase();
  if (from.toLowerCase() === OWNER || amount <= 0) continue;
  if (!type.includes("tip") && !type.includes("donation") && !type.includes("subscription")) continue;
  if (ANONYMOUS.has(from.toLowerCase()) || UNPRINTABLE.has(sha256(from.toLowerCase()))) {
    anonymous++;
    continue;
  }
  people.add(from);
}

// By name: the order says nothing about who gave how much.
const names = [...people].sort(byName);

const json = `${JSON.stringify({ names, anonymous }, null, 2)}\n`;
writeFileSync(OUT, json);
writeFileSync(SITE_OUT, json);

// README: the same names between the markers.
const lines = ["<!-- supporters:start (scripts/supporters.mjs) -->"];
if (names.length) lines.push(names.join(" · "), "");
if (anonymous) lines.push(`…and ${anonymous} anonymous ${anonymous === 1 ? "supporter" : "supporters"}. Thank you all! 💛`, "");
lines.push("<!-- supporters:end -->");
const readme = readFileSync(README, "utf8");
const block = /<!-- supporters:start[\s\S]*?<!-- supporters:end -->/;
if (!block.test(readme)) throw new Error("README.md has no supporters markers");
writeFileSync(README, readme.replace(block, lines.join("\n")));

const n = names.length;
console.log(`${n} named supporters, ${anonymous} anonymous tips → client/src/data/supporters.json, site/supporters.json and README.md`);
