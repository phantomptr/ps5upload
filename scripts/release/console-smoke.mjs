#!/usr/bin/env node
// After a release: a short smoke check on a real PS5 through an engine's HTTP API. Run it through
// scripts/release/console-smoke.sh, which takes the console lock first.
//
//   node scripts/release/console-smoke.mjs --host <ip> [--version X.Y.Z] [--engine URL]
//        [--container NAME] [--pkg PATH]
//
// Checks, in order (each prints PASS, FAIL or SKIP with what it saw):
//   1. the engine answers (and is --version when given); its bundled helper is that version;
//   2. the bundled helper is sent (force) and the console runs it: same version, new instance;
//   3. a 10 MiB file and a folder of small files upload to /data/ps5upload-smoke/<run>/ with the
//      read-back on, every file's CRC32 and size on the console match, then the folder is deleted;
//   4. Minion: with LAN access on, its page and two read-only API routes answer from here; with it
//      off, the engine shows the page's port listening on the console (the setting is never changed);
//   5. PS5Upload Play: the installed-status route answers;
//   6. Stream & Install of a PS5 test package, only when --pkg (PS5UPLOAD_SMOKE_PKG) names one. The
//      package must be a PS5 one (PPSA title id): a PS4 package is refused, never sent;
//   7. the console's log during the run has no crash signature (helper fatal signal, a process
//      killed by a signal, a kernel panic), and the helper still runs the same instance.
// Then it cleans up and prints PASS or FAIL. Exit status: 0 PASS, 1 FAIL, 2 bad usage.
//
// It never puts a console in rest mode, launches anything, writes the registry or changes a setting.
//
// Upload sources live on the ENGINE's file system. With --container (PS5UPLOAD_SMOKE_CONTAINER; the
// default when the engine is the Docker one on 127.0.0.1:19200: "ps5upload"), the files are written
// into a folder this machine shares with the container (a bind mount from `docker inspect`) and
// removed afterwards; otherwise the engine runs here and reads a temp folder directly.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export const SMOKE_ROOT = "/data/ps5upload-smoke";

// ── Pure helpers (tested in console-smoke.test.mjs) ──────────────────────────────────────────

/** Lines of `after` that `before` did not have (the console log has no cursor). */
export function newLogLines(before, after) {
  const seen = new Set(before.split("\n"));
  return after.split("\n").filter((l) => l.trim() && !seen.has(l));
}

/** Crash signatures in console log lines: [{line, why}]. */
export const CRASH_SIGNS = [
  [/\[fatal\] signal \d+/, "the helper died on a signal"],
  [/reaping crashed prior instance/, "a helper instance had crashed"],
  [/exited on signal (?:4|6|8|10|11)\b/, "a process was killed by a crash signal"],
  [/\bpanic:/, "kernel panic"],
  [/Fatal trap \d+/, "kernel fatal trap"],
  [/core dumped/, "a core dump"],
];

export function crashLines(lines) {
  const out = [];
  for (const line of lines) {
    for (const [re, why] of CRASH_SIGNS) {
      if (re.test(line)) {
        out.push({ line: line.trim(), why });
        break;
      }
    }
  }
  return out;
}

/**
 * The title id of a .pkg from its first 0x80 bytes (CNT header, content id at 0x40), or null.
 * PS5 titles are PPSA...; PS4 ones CUSA....
 */
export function pkgTitleId(head) {
  if (head.length < 0x64 || head.readUInt32BE(0) !== 0x7f434e54) return null;
  const contentId = head.subarray(0x40, 0x64).toString("latin1");
  const m = /^[A-Z]{2}\d{4}-([A-Z]{4}\d{5})_\d{2}-/.exec(contentId);
  return m ? m[1] : null;
}

/**
 * Where a PS5 package's metadata container starts: a PS5 package is a finalized image (`\x7FFIH`)
 * whose embedded CNT (content id at its +0x40) sits at the little-endian offset at +0x58. 0 for a
 * CNT package (PS4, or a PS5 one in the old container), null for anything else.
 */
export function pkgCntOffset(head) {
  if (head.length >= 4 && head.readUInt32BE(0) === 0x7f434e54) return 0;
  if (head.length < 0x60 || head.readUInt32BE(0) !== 0x7f464948) return null;
  const off = head.readBigUInt64LE(0x58);
  return off > 0n && off <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(off) : null;
}

/** The helper's instance_id as written in the status reply's text (exact, unlike a JS number). */
export function instanceId(text) {
  return /"instance_id"\s*:\s*"?(\d+)/.exec(text ?? "")?.[1] ?? null;
}

/** For a host path, the engine's path through a container bind mount, or null. */
export function containerPath(mounts, hostPath) {
  for (const m of mounts) {
    if (m.Type !== "bind") continue;
    const src = m.Source.replace(/\/+$/, "");
    if (hostPath === src || hostPath.startsWith(`${src}/`)) return m.Destination.replace(/\/+$/, "") + hostPath.slice(src.length);
  }
  return null;
}

/** A host folder the container sees (a bind mount we can write here), {host, engine}, or null. */
export function writableMount(mounts, canWrite) {
  for (const m of mounts) {
    if (m.Type !== "bind") continue;
    // Docker Desktop on a Mac can report a shared folder as /host_mnt/Users/...: the same folder
    // as /Users/... on this machine.
    for (const host of [m.Source, m.Source.replace(/^\/host_mnt(?=\/)/, "")]) {
      if (canWrite(host)) return { host, engine: m.Destination };
    }
  }
  return null;
}

// ── Running ──────────────────────────────────────────────────────────────────────────────────

const results = [];
function record(status, name, detail = "") {
  results.push({ status, name, detail });
  process.stdout.write(`${status.padEnd(4)}  ${name}${detail ? `: ${detail}` : ""}\n`);
}
const pass = (n, d) => record("PASS", n, d);
const fail = (n, d) => record("FAIL", n, d);
const skip = (n, d) => record("SKIP", n, d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const o = {
    host: null,
    version: null,
    engine: process.env.PS5UPLOAD_SMOKE_ENGINE || "http://127.0.0.1:19200",
    container: process.env.PS5UPLOAD_SMOKE_CONTAINER ?? null,
    pkg: process.env.PS5UPLOAD_SMOKE_PKG || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) usage(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--host") o.host = val();
    else if (a === "--version") o.version = val().replace(/^v/, "");
    else if (a === "--engine") o.engine = val().replace(/\/+$/, "");
    else if (a === "--container") o.container = val();
    else if (a === "--pkg") o.pkg = val();
    else usage(`unknown option ${a}`);
  }
  if (!o.host || !/^[\w.:-]+$/.test(o.host)) usage("--host <console address> is required");
  if (o.version && !/^\d+\.\d+\.\d+$/.test(o.version)) usage("--version is X.Y.Z");
  if (o.container === null && /^https?:\/\/(?:127\.0\.0\.1|localhost):19200$/.test(o.engine)) o.container = "ps5upload";
  if (o.container === "") o.container = null;
  return o;
}

function usage(msg) {
  process.stderr.write(`console-smoke: ${msg}\nusage: console-smoke.mjs --host <ip> [--version X.Y.Z] [--engine URL] [--container NAME] [--pkg PATH]\n`);
  process.exit(2);
}

async function call(o, method, route, body, timeoutMs = 60_000) {
  const r = await fetch(`${o.engine}${route}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: r.status, ok: r.ok, json, text };
}

const q = (o) => `addr=${encodeURIComponent(o.host)}`;

async function helperStatus(o) {
  const r = await call(o, "GET", `/api/ps5/status?${q(o)}`, undefined, 15_000);
  if (!r.ok || !r.json || r.json.error) return null;
  // A 64-bit id: as a JSON number it loses its low digits, so two instances could look the same.
  return { ...r.json, instance_id: instanceId(r.text) ?? String(r.json.instance_id) };
}

function dockerMounts(name) {
  const r = spawnSync("docker", ["inspect", name, "--format", "{{json .Mounts}}"], { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

function canWriteDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Fixture files: {hostDir, engineDir, files: [{rel, size, crc}]}. */
function makeFixtures(o, runId) {
  let base;
  if (o.container) {
    const mounts = dockerMounts(o.container);
    if (!mounts) throw new Error(`docker inspect ${o.container} failed (is the container running? --container "" for an engine on this machine)`);
    const m = writableMount(mounts, canWriteDir);
    if (!m) throw new Error(`container ${o.container} shares no folder this machine can write; upload sources cannot reach it`);
    base = m;
  } else {
    base = { host: os.tmpdir(), engine: os.tmpdir() };
  }
  const hostDir = fs.mkdtempSync(path.join(base.host, `ps5upload-smoke-${runId}-`));
  // On Linux the engine in the container is another user: mkdtemp's 0700 keeps it out.
  fs.chmodSync(hostDir, 0o755);
  const engineDir = path.posix.join(base.engine, path.basename(hostDir));
  const files = [];
  const write = (rel, size) => {
    const p = path.join(hostDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const buf = crypto.randomBytes(size);
    fs.writeFileSync(p, buf);
    files.push({ rel, size, crc: zlib.crc32(buf) >>> 0 });
  };
  write("big.bin", 10 * 1024 * 1024);
  for (let i = 0; i < 24; i++) write(`small/f${String(i).padStart(2, "0")}.bin`, 1 + crypto.randomInt(64 * 1024));
  for (let i = 0; i < 8; i++) write(`small/sub/g${i}.txt`, 1 + crypto.randomInt(4096));
  write("small/empty.bin", 0);
  return { hostDir, engineDir, files };
}

async function waitJob(o, id, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await call(o, "GET", `/api/jobs/${encodeURIComponent(id)}`, undefined, 15_000);
    const st = r.json?.status;
    if (st === "done" || st === "failed") return r.json;
    await sleep(1000);
  }
  return { status: "timeout" };
}

function jobProblem(job) {
  if (job.status !== "done") return `${job.status}: ${job.error ?? job.error_reason ?? ""}`;
  const ack = job.commit_ack ?? {};
  if (ack.readback !== "on") return `the read-back was ${ack.readback ?? "not reported"}, not on`;
  if (ack.rechecked_bytes) return `${ack.rechecked_bytes} bytes read back wrong and were sent again`;
  return null;
}

async function stepEngine(o) {
  const v = await call(o, "GET", "/api/version", undefined, 10_000).catch((e) => ({ ok: false, text: e.message }));
  if (!v.ok || !v.json?.version) {
    fail("engine answers", `${o.engine}: ${v.status ?? ""} ${v.text ?? ""}`.trim());
    return null;
  }
  const b = await call(o, "GET", "/api/payload/bundled", undefined, 10_000);
  const bundled = b.json?.version ?? null;
  if (o.version && v.json.version !== o.version) {
    fail("engine version", `the engine is ${v.json.version}, not ${o.version} (update it first, e.g. the Docker image)`);
    return null;
  }
  if (!b.json?.available || !bundled || b.json.matches === false) {
    fail("engine bundled helper", JSON.stringify(b.json));
    return null;
  }
  pass("engine answers", `${o.engine} is ${v.json.version}, bundled helper ${bundled}`);
  return bundled;
}

async function stepSendHelper(o, want) {
  const before = await helperStatus(o);
  const send = await call(o, "POST", "/api/payload/send?force=true", { host: o.host, bundled: true, force: true }, 120_000);
  if (!send.ok || !send.json?.ok) {
    fail("send the bundled helper", `${send.status} ${send.text.slice(0, 300)}`);
    return null;
  }
  const end = Date.now() + 120_000;
  let st = null;
  while (Date.now() < end) {
    await sleep(2000);
    st = await helperStatus(o).catch(() => null);
    if (st && st.version === want && (!before || st.instance_id !== before.instance_id)) break;
    st = null;
  }
  if (!st) {
    fail("send the bundled helper", `the console did not report helper ${want} in a new instance within 2 minutes`);
    return null;
  }
  pass(
    "send the bundled helper",
    `${send.json.bytes_sent ?? "?"} bytes; console runs ${st.version} (instance ${before?.instance_id ?? "?"} -> ${st.instance_id}, prior ${st.prior_instance})`,
  );
  return st;
}

async function stepStatus(o, st) {
  const s = await helperStatus(o);
  if (!s) {
    fail("helper status", "no answer");
    return;
  }
  pass("helper status", `version ${s.version}, kernel ${s.ps5_kernel}, ${s.command_count} commands, ucred_elevated ${s.ucred_elevated}${st && s.instance_id !== st.instance_id ? " (NEW INSTANCE)" : ""}`);
}

async function stepUpload(o, runId) {
  const settings = await call(o, "GET", "/api/settings", undefined, 10_000);
  if (settings.json?.settings?.verify_writes === false) {
    fail("upload with read-back", "the read-back (Settings, verify_writes) is off on this engine; not changed here");
    return;
  }
  let fx;
  try {
    fx = makeFixtures(o, runId);
  } catch (e) {
    fail("upload with read-back", e.message);
    return;
  }
  const dest = `${SMOKE_ROOT}/${runId}`;
  try {
    const t0 = Date.now();
    const f = await call(o, "POST", "/api/transfer/file", { addr: o.host, src: path.posix.join(fx.engineDir, "big.bin"), dest: `${dest}/big.bin` });
    const fj = f.json?.job_id ? await waitJob(o, f.json.job_id, 300_000) : { status: "failed", error: f.text };
    const fp = jobProblem(fj);
    if (fp) fail("upload 10 MiB file", fp);
    else pass("upload 10 MiB file", `${fj.elapsed_ms ?? Date.now() - t0} ms, read-back on`);

    const t1 = Date.now();
    const d = await call(o, "POST", "/api/transfer/dir", { addr: o.host, src_dir: path.posix.join(fx.engineDir, "small"), dest_root: `${dest}/small` });
    const dj = d.json?.job_id ? await waitJob(o, d.json.job_id, 300_000) : { status: "failed", error: d.text };
    const dp = jobProblem(dj);
    if (dp) fail("upload a folder of small files", dp);
    else pass("upload a folder of small files", `${fx.files.length - 1} files, ${dj.elapsed_ms ?? Date.now() - t1} ms, read-back on`);

    const bad = [];
    for (const file of fx.files) {
      const h = await call(o, "POST", "/api/ps5/fs/hash", { addr: o.host, path: `${dest}/${file.rel}`, algo: "crc32" });
      const got = h.json ?? {};
      if (!h.ok || got.err || got.size !== file.size || (got.crc32 >>> 0) !== file.crc) {
        bad.push(`${file.rel}: want ${file.size} B crc ${file.crc.toString(16)}, got ${JSON.stringify(got).slice(0, 120)}`);
      }
    }
    if (bad.length) fail("hashes on the console", `${bad.length} of ${fx.files.length} differ: ${bad.slice(0, 3).join("; ")}`);
    else pass("hashes on the console", `${fx.files.length} files, size and CRC32 match`);
  } finally {
    const del = await call(o, "POST", "/api/ps5/fs/delete", { addr: o.host, path: SMOKE_ROOT }, 300_000).catch((e) => ({ ok: false, text: e.message }));
    if (del.ok) pass("delete the smoke folder", SMOKE_ROOT);
    else fail("delete the smoke folder", `${del.status ?? ""} ${del.text?.slice(0, 200) ?? ""}`);
    fs.rmSync(fx.hostDir, { recursive: true, force: true });
  }
}

async function stepMinion(o) {
  const t = await call(o, "POST", "/api/ps5/minion/tile", { addr: o.host }, 20_000);
  if (!t.ok || !t.json) {
    fail("Minion settings (read)", `${t.status} ${t.text.slice(0, 200)}`);
    return;
  }
  if (t.json.supported === false) {
    skip("Minion", "this helper has no Minion switch");
    return;
  }
  const port = t.json.port || 9180;
  if (t.json.enabled === false) {
    skip("Minion", "turned off on this console (the owner's setting; left as it is)");
    return;
  }
  if (t.json.lan) {
    const base = `http://${o.host}:${port}`;
    try {
      const page = await fetch(`${base}/`, { signal: AbortSignal.timeout(15_000) });
      const html = await page.text();
      if (!page.ok || !/<html/i.test(html)) throw new Error(`GET / -> ${page.status}`);
      const tok = await fetch(`${base}/api/token`, { signal: AbortSignal.timeout(15_000) });
      const token = (await tok.json().catch(() => ({}))).token;
      if (!tok.ok || !token) throw new Error(`GET /api/token -> ${tok.status}`);
      const seen = [];
      for (const route of ["/api/status", "/api/volumes"]) {
        const r = await fetch(`${base}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json", "X-PS5U-Token": token },
          body: "{}",
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) throw new Error(`POST ${route} -> ${r.status}`);
        await r.json();
        seen.push(route);
      }
      pass("Minion page and API", `${base}/ (${html.length} B), ${seen.join(", ")} answer`);
    } catch (e) {
      fail("Minion page and API", `LAN access is on but ${e.message}`);
    }
    return;
  }
  const ports = await call(o, "GET", `/api/ps5/net/ports?${q(o)}`, undefined, 20_000);
  const p = (ports.json?.ports ?? []).find((x) => x.port === port && x.proto !== "udp");
  if (p) pass("Minion page (through the engine)", `LAN access is off (left off): port ${port} listens on the console (scope ${p.scope})`);
  else fail("Minion page (through the engine)", `Minion is on but nothing listens on ${port}: ${ports.text.slice(0, 200)}`);
}

async function stepPlay(o) {
  const r = await call(o, "GET", `/api/play/app/installed?${q(o)}`, undefined, 30_000);
  if (!r.ok || !r.json?.title_id) {
    fail("PS5Upload Play status", `${r.status} ${r.text.slice(0, 200)}`);
    return;
  }
  const inst = r.json.installed;
  pass("PS5Upload Play status", `${r.json.title_id}: ${inst ? `installed ${inst.version} (${inst.kind})` : "not installed"}, bundled ${r.json.bundled?.version ?? "none"}, action ${r.json.action}`);
}

async function stepPkg(o) {
  if (!o.pkg) {
    skip("Stream & Install", "no test package configured (PS5UPLOAD_SMOKE_PKG: a small known-good PS5 .pkg)");
    return;
  }
  let head, cntAt;
  try {
    const fd = fs.openSync(o.pkg, "r");
    head = Buffer.alloc(0x80);
    fs.readSync(fd, head, 0, 0x80, 0);
    // A PS5 package (\x7FFIH) keeps its content id in the CNT it embeds; read that one's head.
    cntAt = pkgCntOffset(head);
    if (cntAt) {
      head = Buffer.alloc(0x80);
      fs.readSync(fd, head, 0, 0x80, cntAt);
    }
    fs.closeSync(fd);
  } catch (e) {
    fail("Stream & Install", `cannot read ${o.pkg} here: ${e.message}`);
    return;
  }
  const title = pkgTitleId(head);
  // A finalized PS5 image is a PS5 package whatever its title id (FAKE#####, IV...); a CNT one
  // must be a PPSA title (CUSA is PS4: never sent).
  if (!title || !(cntAt > 0 || title.startsWith("PPSA"))) {
    fail("Stream & Install", `${path.basename(o.pkg)} is ${title ?? "not a package"}: only a PS5 (PPSA) package is installed; PS4 packages are never sent`);
    return;
  }
  let enginePath = o.pkg;
  if (o.container) {
    enginePath = containerPath(dockerMounts(o.container) ?? [], path.resolve(o.pkg));
    if (!enginePath) {
      fail("Stream & Install", `${o.pkg} is not in a folder the container ${o.container} shares`);
      return;
    }
  }
  const start = await call(o, "POST", "/api/pkg/install", { addr: o.host, source: { host_file: enginePath }, options: { force_stream: true } }, 60_000);
  const job = start.json?.job;
  if (!start.ok || !job) {
    fail("Stream & Install", `${start.status} ${start.text.slice(0, 300)}`);
    return;
  }
  const end = Date.now() + 20 * 60_000;
  let st = null;
  while (Date.now() < end) {
    await sleep(3000);
    st = (await call(o, "GET", `/api/pkg/install/status?job=${encodeURIComponent(job)}`, undefined, 15_000)).json;
    if (st?.phase === "done" || st?.phase === "failed") break;
  }
  if (st?.phase === "done" && st.verdict === "installed") {
    pass("Stream & Install", `${title} installed by ${st.route ?? "?"} (${st.metrics?.throughput_mbps ?? "?"} MB/s); not launched`);
  } else {
    if (st?.phase !== "done" && st?.phase !== "failed") await call(o, "POST", "/api/pkg/install/stop", { job }).catch(() => {});
    fail("Stream & Install", `${title}: phase ${st?.phase ?? "?"}, verdict ${st?.verdict ?? "?"}, ${st?.code ?? ""} ${st?.reason ?? ""} ${st?.hint ?? ""}`.trim());
  }
}

async function syslog(o) {
  const r = await call(o, "GET", `/api/ps5/syslog/tail?${q(o)}`, undefined, 30_000).catch(() => null);
  return r?.ok && typeof r.json?.text === "string" ? r.json.text : null;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const runId = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${crypto.randomBytes(2).toString("hex")}`;
  process.stdout.write(`console smoke ${runId}: console ${o.host}, engine ${o.engine}${o.container ? ` (container ${o.container})` : ""}${o.version ? `, expecting ${o.version}` : ""}\n`);
  const logBefore = await syslog(o);
  try {
    const want = await stepEngine(o);
    if (!want) return;
    const st = await stepSendHelper(o, o.version ?? want);
    if (!st) return;
    await stepStatus(o, st);
    await stepUpload(o, runId);
    await stepMinion(o);
    await stepPlay(o);
    await stepPkg(o);
    const after = await helperStatus(o);
    if (!after) fail("helper still running", "no answer at the end");
    else if (after.instance_id !== st.instance_id) fail("helper still running", `a new instance (${after.instance_id}) replaced ${st.instance_id} during the run`);
    else pass("helper still running", `same instance ${after.instance_id}`);
  } catch (e) {
    fail("smoke run", e.stack ?? String(e));
  } finally {
    const logAfter = await syslog(o);
    if (logBefore === null || logAfter === null) {
      fail("console log", "could not read the console log (syslog/tail)");
    } else {
      const fresh = newLogLines(logBefore, logAfter);
      const crashes = crashLines(fresh);
      if (crashes.length) fail("no crash in the console log", crashes.slice(0, 5).map((c) => `${c.why}: ${c.line}`).join(" | "));
      else pass("no crash in the console log", `${fresh.length} new lines, no crash signature`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await main();
  const failed = results.filter((r) => r.status === "FAIL").length;
  const skipped = results.filter((r) => r.status === "SKIP");
  const passed = results.filter((r) => r.status === "PASS").length;
  process.stdout.write(
    `\nconsole smoke: ${failed ? "FAIL" : "PASS"} (${passed} passed, ${failed} failed, ${skipped.length} skipped${skipped.length ? `: ${skipped.map((s) => s.name).join(", ")}` : ""})\n`,
  );
  process.exitCode = failed ? 1 : 0;
}
