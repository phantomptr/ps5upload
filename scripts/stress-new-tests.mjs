#!/usr/bin/env node
// Stress gate for new and changed tests: runs each test this branch added or changed about 20
// times, quiet, with every CPU kept busy, and as on a small slow runner, and reports the ones that
// do not pass every time.
//
//   node scripts/stress-new-tests.mjs                       # what changed since origin/main
//   node scripts/stress-new-tests.mjs --base HEAD^1         # a PR's merge commit (CI)
//   node scripts/stress-new-tests.mjs --files payload/tests/smbd_copy_selftest.c
//   node scripts/stress-new-tests.mjs --list                # what would run, nothing else
//   make stress-new-tests                                   # the same as the first line
//
// Why: a timing test that passes on a fast Mac can fail on CI's slower, sanitized Linux runners.
// 13.0.22's PR gate failed four times that way in one day (an SMB copy thread count, two Stream &
// Install relay self-tests, an AVA1 read-back pacing test). A test run once proves little; a test
// run 20 times, under ASan + UBSan, under CPU load and slowed down, shows what CI will see.
//
// What it picks (added or modified files only):
//   C      payload/tests/*.c: the commands `make test-payload` runs for that file, read from a dry
//          run of the Makefile (so they never drift), built with ASan + UBSan when the Makefile
//          build has no sanitizer (--no-sanitize keeps the Makefile's flags).
//   Rust   <crate>/tests/<name>.rs: that test binary. <crate>/src/**.rs: the tests of that module
//          when the change touches the file's test code (at or below its first #[cfg(test)], or
//          a tests.rs file). Run with cargo nextest, --retries 0. ps5upload-ctest is built with
//          AVA1_CTEST_SANITIZE=1 on Linux (the sanitized CI job's build) unless --no-sanitize.
//   vitest client/**/*.test.ts(x).
//
// Options:
//   --base <ref>        compare against the merge base with this ref (default origin/main)
//   --files <a,b,...>   these files instead of the changed ones
//   --runs <n>          runs per test (default 20; STRESS_RUNS)
//   --load <modes>      which conditions the runs are split over, in order (default
//                       quiet,busy,slow):
//                         quiet  nothing else running
//                         busy   one busy loop per CPU beside the test (--load-procs)
//                         slow   the test alone, run like a small, slow CI runner: on macOS at
//                                background QoS (taskpolicy -b: efficiency cores only, throttled
//                                I/O, coalesced timers), on Linux on two CPUs (taskset) at nice 10
//                       Busy loops alone barely slow a test on a many-core machine: the relay
//                       read-ahead test that failed CI with 23 misses had 2-4 here under 30 busy
//                       loops and 26-44 at background QoS. Both together starve a test outright
//                       (its requests time out), which says nothing about CI, so never both.
//   --load-procs <n>    busy loops for the busy runs (default: one per CPU)
//   --budget <secs>     time per test set (default 600; STRESS_BUDGET); rounds it cuts off are
//                       noted, never counted as failures
//   --kinds <c,rust,vitest>  only these kinds
//   --shard <i/n>       only every n-th test set of a kind, from the i-th: n machines share the work
//   --exclude <a/,b/>   leave out files under these prefixes (CI: client/src-tauri/, whose tests
//                       need the desktop build's system libraries)
//   --no-sanitize       build C as the Makefile does, ps5upload-ctest without sanitizers
//   --list              print the plan and exit 0
//   --github-output     with --list: also print c=/rust=/vitest=/any= lines (for $GITHUB_OUTPUT)
//
// The load is plain busy loops, one process per CPU, started by this script and stopped by their
// PIDs when the busy runs end (and on exit or Ctrl-C). Exit status: 0 when every test passed
// every run, 1 when one did not (FLAKY: some runs failed; FAILS: every run failed) or a set did
// not build, 2 on bad usage.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

// ── Changed files ────────────────────────────────────────────────────────────────────────────

export const KINDS = ["c", "rust", "vitest"];

/** The kind of test a changed path holds, or null. */
export function kindOf(file) {
  if (/^payload\/tests\/[^/]+\.c$/.test(file)) return "c";
  if (/\.rs$/.test(file) && rustCrateOf(file)) return "rust";
  if (/^client\/.+\.test\.tsx?$/.test(file) && !file.startsWith("client/e2e/")) return "vitest";
  return null;
}

/**
 * Where a Rust file sits: {crateDir, rel} with rel relative to the crate (src/... or tests/...),
 * or null when it is neither a crate's src nor its tests.
 */
export function rustCrateOf(file) {
  const m = /^(engine\/crates\/[^/]+|client\/src-tauri)\/((?:src|tests)\/.+\.rs)$/.exec(file);
  return m ? { crateDir: m[1], rel: m[2] } : null;
}

/** New-side line ranges a `git diff -U0` touches: [{start, end}] (end inclusive; a pure removal is a point). */
export function changedRanges(diffText) {
  const ranges = [];
  for (const line of diffText.split("\n")) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    ranges.push(count === 0 ? { start, end: start } : { start, end: start + count - 1 });
  }
  return ranges;
}

/** The module path of a crate source file: src/lib.rs -> "", src/a/mod.rs -> "a", src/a/b.rs -> "a::b". */
export function modulePath(rel) {
  const parts = rel.replace(/^src\//, "").replace(/\.rs$/, "").split("/");
  if (parts[0] === "bin") return null; // a binary target: no lib module path
  const last = parts.at(-1);
  if (parts.length === 1 && (last === "lib" || last === "main")) return "";
  if (last === "mod") parts.pop();
  return parts.join("::");
}

/** True when the change to a src file touches its test code (see the header). */
export function touchesTestCode(rel, source, ranges) {
  if (/(?:^|\/)tests?\.rs$|_tests?\.rs$/.test(rel) || /\/tests\//.test(rel.replace(/^src/, ""))) return true;
  const lines = source.split("\n");
  const first = lines.findIndex((l) => /^\s*#\[cfg\(test\)\]/.test(l));
  if (first < 0) return false;
  return ranges.some((r) => r.end >= first + 1);
}

/** The nextest filter for one Rust file, or null with a reason. */
export function nextestFilter(rel) {
  const t = /^tests\/([^/]+)\.rs$/.exec(rel);
  if (t) return { expr: `binary(${t[1]})` };
  if (rel.startsWith("tests/")) return { skip: "a helper shared by the crate's test binaries: not stressed on its own" };
  const bin = /^src\/bin\/([^/]+)(?:\.rs|\/main\.rs)$/.exec(rel);
  if (bin) return { expr: `binary(${bin[1]})` };
  const mod = modulePath(rel);
  if (mod === null) return { skip: "not a module of the crate's library" };
  const kind = rel === "src/main.rs" ? "kind(bin)" : "kind(lib)";
  const prefix = mod === "" ? "tests::" : `${mod}::`;
  return { expr: `${kind} & test(/^${prefix}/)` };
}

// ── The Makefile's self-test commands ────────────────────────────────────────────────────────

/** Logical shell commands of a `make -n` listing (backslash-newline joined). */
export function logicalCommands(text) {
  return text
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

const COMPILERS = /^(?:\S*\/)?(?:cc|gcc|clang|c\+\+|g\+\+|clang\+\+)(?:-\d+)?(?:\s|$)/;

/**
 * For one payload/tests file, the commands `make test-payload` runs for it:
 * {builds: [cmd], runs: [cmd], preps: [cmd]} from a `make -n -o payload MAKE=: test-payload`
 * listing. A build is a compiler command naming the file; a run is any later command naming the
 * binary a build writes (-o); a prep is a fixture `mkdir -p` under the self-test folder, or a
 * sub-make (`: ... -C <dir> ...` under MAKE=:) whose folder the build reads from, or one of a
 * file target the build links (`: --no-print-directory <dir>/libx.a`), or the compile of an object the
 * build links.
 */
export function selftestCommands(cmds, testFile) {
  const builds = [];
  const bins = [];
  for (const c of cmds) {
    if (!COMPILERS.test(c)) continue;
    if (!c.split(" ").includes(testFile)) continue;
    const o = /(?:^|\s)-o\s+(\S+)/.exec(c);
    if (!o) continue;
    builds.push(c);
    bins.push(o[1]);
  }
  const runs = [];
  for (const c of cmds) {
    if (COMPILERS.test(c) || /^echo\s/.test(c)) continue;
    const words = c.split(" ");
    if (bins.some((b) => words.includes(b))) runs.push(c);
  }
  const preps = [];
  for (const c of cmds) {
    const sub = /^: .*-C (\S+)/.exec(c);
    // Not one that only checks (`frame-check`, the stack frames of the PS5 build): no test is built
    // from it, and it needs the PS5 SDK, which this runs without.
    if (sub && !/-check$/.test(c.trim()) && builds.some((b) => b.includes(` ${sub[1]}/`))) {
      preps.push(c.replace(/^: /, "make "));
    }
    // A sub-make of a file the build links (`$(MAKE) --no-print-directory <lib.a>`, e.g. the
    // host BearSSL library): built first, or a fresh checkout has nothing to link.
    const file = /^: ((?:-\S+ )*)(\S+\.(?:a|o|so|dylib))$/.exec(c);
    if (file && builds.some((b) => b.split(" ").includes(file[2]))) preps.push(`make ${file[1]}${file[2]}`);
    if (/^mkdir -p \S+$/.test(c)) preps.push(c);
    // An object the build links, compiled by the recipe itself: without it an older one is tested.
    const obj = COMPILERS.test(c) && /\s-c\s/.test(c) ? /(?:^|\s)-o\s+(\S+\.o)(?:\s|$)/.exec(c) : null;
    if (obj && builds.some((b) => b.split(" ").includes(obj[1]))) preps.push(c);
  }
  return { builds, runs, preps: [...new Set(preps)] };
}

/** Whether `make test-payload` has the file and leaves it out on this system. */
export function skippedHere(cmds, testFile) {
  return cmds.some((c) => c.startsWith(": ") && c.split(" ").includes(testFile));
}

/** A compile command with ASan + UBSan added when it has no sanitizer of its own. */
export function withSanitizers(cmd) {
  if (/-fsanitize=/.test(cmd)) return cmd;
  return cmd.replace(COMPILERS, (m) => `${m.trimEnd()} -g -fsanitize=address,undefined -fno-sanitize-recover=undefined `);
}

/**
 * Builds that differ only in their output (the Makefile's plain and ASan builds of one test, once
 * both are sanitized) are one build: keeps the first, and drops the runs of the others' binaries.
 */
export function dedupeBuilds(builds, runs) {
  const seen = new Map();
  const dropped = new Set();
  const kept = [];
  for (const b of builds) {
    const bin = /(?:^|\s)-o\s+(\S+)/.exec(b)?.[1];
    const key = b.replace(/(?:^|\s)-o\s+\S+/, " ");
    if (seen.has(key)) {
      if (bin) dropped.add(bin);
      continue;
    }
    seen.set(key, bin);
    kept.push(b);
  }
  return { builds: kept, runs: runs.filter((r) => !r.split(" ").some((w) => dropped.has(w))) };
}

// ── Results ──────────────────────────────────────────────────────────────────────────────────

export const CONDITIONS = ["quiet", "busy", "slow"];

/** Per-test tallies: name -> {runs, failed, by: {quiet|busy|slow: {runs, failed}}}. */
export class Tally {
  constructor() {
    this.tests = new Map();
  }
  add(name, passed, condition) {
    const t = this.tests.get(name) ?? { runs: 0, failed: 0, by: {} };
    const c = (t.by[condition] ??= { runs: 0, failed: 0 });
    t.runs += 1;
    c.runs += 1;
    if (!passed) {
      t.failed += 1;
      c.failed += 1;
    }
    this.tests.set(name, t);
  }
}

/** "quiet 0/7, busy 0/7, slow 2/6" */
export function byCondition(t) {
  return CONDITIONS.filter((c) => t.by[c]).map((c) => `${c} ${t.by[c].failed}/${t.by[c].runs}`).join(", ");
}

/** ok, FLAKY or FAILS for a tally. */
export function verdict(t) {
  if (t.failed === 0) return "ok";
  return t.failed === t.runs ? "FAILS" : "FLAKY";
}

/** nextest's per-test status lines: [{name, passed}]. */
export function parseNextest(out) {
  const res = [];
  const re = /^\s*(PASS|FAIL|SIGSEGV|SIGABRT|SIGBUS|SIGKILL|SIGTERM|SIG\w+|TIMEOUT|ABORT|LEAK|LEAK-FAIL|TRY \d+ FAIL)\s+\[\s*[\d.]+s\]\s+(?:\(\s*\d+\/\d+\)\s+)?(\S+)\s+(\S+)\s*$/;
  for (const line of out.split("\n")) {
    const m = re.exec(line);
    if (!m) continue;
    res.push({ name: `${m[2]} ${m[3]}`, passed: m[1] === "PASS" || m[1] === "LEAK" });
  }
  return res;
}

/** vitest's JSON report: [{name, passed}] (skipped and todo tests left out). */
export function parseVitestJson(json, root) {
  const res = [];
  for (const file of json.testResults ?? []) {
    const rel = path.relative(root, file.name ?? "").replaceAll(path.sep, "/");
    const results = file.assertionResults ?? [];
    if (results.length === 0 && file.status === "failed") {
      res.push({ name: `${rel} (the file)`, passed: false });
    }
    for (const a of results) {
      if (a.status !== "passed" && a.status !== "failed") continue;
      res.push({ name: `${rel} > ${a.fullName ?? a.title}`, passed: a.status === "passed" });
    }
  }
  return res;
}

/** The runs split over the conditions, in order: [{condition, runs}] (the last ones get the rest). */
export function phases(conditions, runs) {
  const n = conditions.length;
  return conditions
    .map((condition, i) => ({ condition, runs: Math.floor(runs / n) + (i >= n - (runs % n) ? 1 : 0) }))
    .filter((p) => p.runs > 0);
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

/** "2/3" as [2, 3], or null. */
export function parseShard(s) {
  const m = /^(\d+)\/(\d+)$/.exec(s);
  const [i, n] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  return i >= 1 && i <= n ? [i, n] : null;
}

/** The test sets of this shard; every set is in exactly one of the n. */
export function shardOf(sets, shard) {
  return shard ? sets.filter((_, k) => k % shard[1] === shard[0] - 1) : sets;
}

function parseArgs(argv) {
  const o = {
    base: "origin/main",
    files: null,
    runs: Number(process.env.STRESS_RUNS || 20),
    load: [...CONDITIONS],
    loadProcs: os.availableParallelism?.() ?? os.cpus().length,
    budget: Number(process.env.STRESS_BUDGET || 600),
    kinds: new Set(KINDS),
    exclude: [],
    shard: null,
    sanitize: true,
    list: false,
    githubOutput: false,
  };
  const val = (i) => {
    if (i + 1 >= argv.length) usage(`${argv[i]} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") o.base = val(i++);
    else if (a === "--files") o.files = val(i++).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--runs") o.runs = Number(val(i++));
    else if (a === "--load") o.load = val(i++).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--load-procs") o.loadProcs = Number(val(i++));
    else if (a === "--budget") o.budget = Number(val(i++));
    else if (a === "--kinds") o.kinds = new Set(val(i++).split(","));
    else if (a === "--shard") o.shard = parseShard(val(i++)) ?? usage("--shard is i/n, like 1/2");
    else if (a === "--exclude") o.exclude = val(i++).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--no-sanitize") o.sanitize = false;
    else if (a === "--list") o.list = true;
    else if (a === "--github-output") o.githubOutput = true;
    else if (a === "-h" || a === "--help") usage();
    else usage(`unknown option ${a}`);
  }
  if (!Number.isInteger(o.runs) || o.runs < 1) usage("--runs must be a whole number from 1");
  if (o.load.length === 0 || o.load.some((c) => !CONDITIONS.includes(c))) usage("--load is a list of quiet, busy, slow");
  if (!Number.isInteger(o.loadProcs) || o.loadProcs < 1) usage("--load-procs must be a whole number from 1");
  if (!(o.budget > 0)) usage("--budget must be a number of seconds");
  for (const k of o.kinds) if (!KINDS.includes(k)) usage(`unknown kind ${k}`);
  return o;
}

function usage(msg) {
  if (msg) process.stderr.write(`stress-new-tests: ${msg}\n`);
  process.stderr.write("usage: node scripts/stress-new-tests.mjs [--base REF | --files A,B] [--runs N] [--load quiet,busy,slow] [--load-procs N] [--budget SECS] [--kinds c,rust,vitest] [--shard I/N] [--exclude A/,B/] [--no-sanitize] [--list [--github-output]]\n");
  process.exit(2);
}

function git(args) {
  const r = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
}

/** The changed files (added/modified, committed or not) and the commit to diff against. */
function changedFiles(base) {
  const mb = git(["merge-base", base, "HEAD"]).trim();
  const files = git(["diff", "--no-renames", "--name-only", "--diff-filter=AM", mb]).split("\n").filter(Boolean);
  return { mb, files };
}

/** Plan: {c: [file], rust: Map(pkgKey -> {workspace, pkg, exprs, files}), vitest: [file], notes: []} */
function plan(opts) {
  let files;
  let mb = null;
  if (opts.files) {
    files = opts.files;
  } else {
    ({ mb, files } = changedFiles(opts.base));
  }
  const out = { c: [], rust: new Map(), vitest: [], notes: [] };
  for (const f of files) {
    const kind = kindOf(f);
    if (!kind || !opts.kinds.has(kind)) continue;
    if (opts.exclude.some((x) => f.startsWith(x))) {
      out.notes.push(`${f}: left out (--exclude)`);
      continue;
    }
    if (!fs.existsSync(path.join(repoRoot, f))) {
      out.notes.push(`${f}: not in the tree, skipped`);
      continue;
    }
    if (kind === "c") out.c.push(f);
    else if (kind === "vitest") out.vitest.push(f);
    else {
      const { crateDir, rel } = rustCrateOf(f);
      const filter = nextestFilter(rel);
      if (filter.skip) {
        out.notes.push(`${f}: ${filter.skip}`);
        continue;
      }
      if (rel.startsWith("src/") && !opts.files) {
        const diff = git(["diff", "-U0", mb, "--", f]);
        const source = fs.readFileSync(path.join(repoRoot, f), "utf8");
        if (!touchesTestCode(rel, source, changedRanges(diff))) continue;
      }
      const workspace = cargoWorkspace(crateDir);
      const pkg = packageName(crateDir);
      if (!workspace || !pkg) {
        out.notes.push(`${f}: no Cargo workspace or package name found, skipped`);
        continue;
      }
      const key = `${workspace}|${pkg}`;
      const entry = out.rust.get(key) ?? { workspace, pkg, exprs: [], files: [] };
      entry.exprs.push(filter.expr);
      entry.files.push(f);
      out.rust.set(key, entry);
    }
  }
  return out;
}

function cargoWorkspace(crateDir) {
  let dir = crateDir;
  while (dir && dir !== ".") {
    if (fs.existsSync(path.join(repoRoot, dir, "Cargo.lock"))) return dir;
    dir = path.dirname(dir);
  }
  return null;
}

function packageName(crateDir) {
  try {
    const toml = fs.readFileSync(path.join(repoRoot, crateDir, "Cargo.toml"), "utf8");
    const pkg = toml.split(/^\[/m).find((s) => s.startsWith("package]"));
    return /^name\s*=\s*"([^"]+)"/m.exec(pkg ?? "")?.[1] ?? null;
  } catch {
    return null;
  }
}

// ── Load ─────────────────────────────────────────────────────────────────────────────────────

const burners = new Set();

function startLoad(n) {
  for (let i = 0; i < n; i++) {
    const child = spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" });
    burners.add(child.pid);
  }
  say(`load: ${n} CPU burners started (PIDs ${[...burners].join(" ")})`);
}

function stopLoad() {
  if (burners.size === 0) return;
  const pids = [...burners];
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
    burners.delete(pid);
  }
  say(`load: stopped PIDs ${pids.join(" ")}`);
}

process.on("exit", stopLoad);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    stopLoad();
    process.exit(130);
  });
}

// ── Running ──────────────────────────────────────────────────────────────────────────────────

function say(s) {
  process.stdout.write(`${s}\n`);
}

let logDir = null;
const savedLogs = new Map();

/** Keeps the first failing output per test name. */
function keepLog(name, text) {
  if (savedLogs.has(name)) return;
  logDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "stress-new-tests-"));
  const file = path.join(logDir, `${savedLogs.size + 1}.log`);
  fs.writeFileSync(file, text);
  savedLogs.set(name, file);
}

export function sh(cmd, { cwd = repoRoot, env = process.env, timeoutSec = 900 } = {}) {
  const r = spawnSync("sh", ["-c", cmd], {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 256 << 20,
    timeout: timeoutSec * 1000,
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? (r.signal ? 128 : 1), out: `${r.stdout ?? ""}${r.stderr ?? ""}`, timedOut: r.error?.code === "ETIMEDOUT" };
}

/** What a slow round's command runs under (see --load): an argv prefix. */
export function throttlePrefix(platform, has, cpus) {
  if (platform === "darwin" && has("taskpolicy")) return ["taskpolicy", "-b"];
  const out = [];
  if (platform === "linux" && has("taskset") && cpus > 2) out.push("taskset", "-c", "0,1");
  if (has("nice")) out.push("nice", "-n", "10");
  return out;
}

let prefixCache = null;
function throttle(condition) {
  if (condition !== "slow") return [];
  prefixCache ??= throttlePrefix(
    process.platform,
    (cmd) => spawnSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", cmd]).status === 0,
    os.availableParallelism?.() ?? os.cpus().length,
  );
  return prefixCache;
}

/**
 * A slow round runs several times slower, so the Makefile's hang limit (run-limited.pl <secs>)
 * is raised by this factor for it: a slow run that only ran long is not a hang.
 */
export const SLOW_LIMIT_FACTOR = 5;

export function longerLimit(cmd, factor) {
  return cmd.replace(/(run-limited\.pl )(\d+)/, (_, a, n) => `${a}${Number(n) * factor}`);
}

/** A command as a round in this condition runs it. */
function niced(condition, bin, args) {
  const pre = throttle(condition);
  return pre.length ? [pre[0], [...pre.slice(1), bin, ...args]] : [bin, args];
}

/**
 * Runs `round(condition)` per phase until each phase's runs are done or its budget is spent.
 * A round answers "failed", "stop" (nothing to run: no more rounds), "cut" (killed at the time
 * limit it was given: not counted, no more rounds in this phase) or nothing (passed).
 * Returns the notes, how many rounds finished in all, and how many were cut.
 */
export function rounds(label, opts, round) {
  const ps = phases(opts.load, opts.runs);
  const notes = [];
  let finished = 0;
  let cut = 0;
  for (const p of ps) {
    if (p.condition === "busy") startLoad(opts.loadProcs);
    const budget = opts.budget / ps.length;
    const start = Date.now();
    let done = 0;
    try {
      for (; done < p.runs; done++) {
        const left = budget - (Date.now() - start) / 1000;
        if (left <= 0) break;
        const r = round(p.condition, Math.max(60, Math.ceil(left) + 60));
        if (r === "cut") cut += 1;
        if (r === "stop" || r === "cut") break;
        // . every test passed this round, x one failed
        process.stdout.write(r === "failed" ? "x" : ".");
      }
    } finally {
      if (p.condition === "busy") stopLoad();
    }
    process.stdout.write("\n");
    finished += done;
    if (done < p.runs) notes.push(`${label}: ${p.condition} runs stopped at ${done} of ${p.runs} (time budget)`);
  }
  return { notes, finished, cut };
}

/**
 * What to report when a set never finished one run: every round it started was killed at its time
 * limit, so nothing was counted. A test that hangs looks exactly like this, and so does a set too
 * slow for the budget; either way nothing was checked, and the gate must not pass on it. (A set
 * with a round that did finish only gets its "stopped at" notes: a later round cut off by the
 * budget is not a failure of the test.) Null when a round finished or none was cut.
 */
export function neverFinished(label, { finished, cut }, budget) {
  if (finished > 0 || cut === 0) return null;
  return `${label}: no run finished: every one was killed at its time limit (budget ${budget}s a set). A test hangs, or the set needs a longer --budget; nothing was checked.`;
}

/** Runs the rounds of a set, keeps their notes, and reports a set that never finished one. */
function stress(label, opts, problems, notes, round) {
  const r = rounds(label, opts, round);
  notes.push(...r.notes);
  const stuck = neverFinished(label, r, opts.budget);
  if (stuck) problems.push(stuck);
}

function runC(files, opts, tally, problems, notes) {
  if (files.length === 0) return;
  const dry = sh("make -n -o payload MAKE=: test-payload");
  if (dry.code !== 0) {
    problems.push(`C: could not read the Makefile's test-payload commands:\n${dry.out.slice(-2000)}`);
    return;
  }
  const cmds = logicalCommands(dry.out);
  for (const file of files) {
    const found = selftestCommands(cmds, file);
    const { preps } = found;
    if (found.builds.length === 0 || found.runs.length === 0) {
      // The Makefile puts ":" before the self-tests this system can't run (SELFTEST_BSD_CC).
      if (skippedHere(cmds, file)) {
        notes.push(`${file}: not run here, make test-payload runs it on macOS and FreeBSD only`);
        continue;
      }
      problems.push(`${file}: make test-payload neither builds nor runs it (add it to the Makefile)`);
      continue;
    }
    // CC names the compiler where plain `cc` is the wrong one (GCC rejects some payload C clang takes).
    const cc = (b) => (process.env.CC ? b.replace(/^cc(?=\s)/, process.env.CC) : b);
    const { builds, runs } = dedupeBuilds(
      found.builds.map((b) => cc(opts.sanitize ? withSanitizers(b) : b)),
      found.runs,
    );
    say(`\n== C ${file}: ${builds.length} build(s), ${runs.length} run(s) a round${opts.sanitize ? ", ASan + UBSan" : ""}`);
    let built = true;
    for (const c of [...preps, ...builds]) {
      const r = sh(c);
      if (r.code !== 0) {
        problems.push(`${file}: did not build:\n$ ${c}\n${r.out.slice(-3000)}`);
        built = false;
        break;
      }
    }
    if (!built) continue;
    const names = runs.map((r) => {
      const bin = r.split(" ").find((w) => /\/build\/selftests\//.test(w)) ?? r;
      const args = r.split(" ").slice(r.split(" ").indexOf(bin) + 1).join(" ");
      return `${file} [${path.basename(bin)}${args ? ` ${args}` : ""}]`;
    });
    const env = { ...process.env, ASAN_OPTIONS: process.env.ASAN_OPTIONS ?? "detect_leaks=0", UBSAN_OPTIONS: process.env.UBSAN_OPTIONS ?? "print_stacktrace=1" };
    stress(file, opts, problems, notes, (condition, timeoutSec) => {
      let failed = false;
      for (const [i, cmd] of runs.entries()) {
        const pre = throttle(condition);
        const run = condition === "slow" ? longerLimit(cmd, SLOW_LIMIT_FACTOR) : cmd;
        const r = sh(pre.length ? `${pre.join(" ")} ${run}` : run, { env, timeoutSec });
        // Killed here because the set's time budget ran out (timeoutSec is what was left of it):
        // a round cut off, not a failure of the test (the test's own limit is run-limited's,
        // which exits 124 with a TIMEOUT line and counts). A set whose every round ends this
        // way is reported (neverFinished).
        if (r.timedOut) return "cut";
        tally.add(names[i], r.code === 0, condition);
        if (r.code !== 0) {
          failed = true;
          keepLog(names[i], `$ ${cmd}\n(exit ${r.code}, ${condition} run)\n${r.out}`);
        }
      }
      return failed ? "failed" : undefined;
    });
  }
}

function runRust(groups, opts, tally, problems, notes) {
  for (const { workspace, pkg, exprs, files } of groups.values()) {
    if (pkg === "ps5upload-ctest" && process.platform !== "linux") {
      // Its CI jobs (payload C over AVA1, the sanitized build) run on Linux only; on a macOS
      // runner the C did not build (13.1.17), and a Mac adds nothing they don't check.
      notes.push(`${pkg} (${files.join(", ")}): left out on ${process.platform}; its CI jobs run it on Linux`);
      continue;
    }
    const expr = `package(${pkg}) & (${[...new Set(exprs)].map((e) => `(${e})`).join(" | ")})`;
    const env = { ...process.env, CARGO_TERM_COLOR: "never", NEXTEST_HIDE_PROGRESS_BAR: "1" };
    if (opts.sanitize && pkg === "ps5upload-ctest" && process.platform === "linux") {
      // The sanitized CI job's build (engine-ci.yml, ava1-ctest-sanitize; Linux only, as there: on
      // macOS the sanitized C units do not link into the Rust test binaries).
      env.AVA1_CTEST_SANITIZE = "1";
      env.ASAN_OPTIONS ??= "detect_leaks=0";
      if (process.platform === "linux") {
        env.CC ??= "clang";
        env.RUSTFLAGS ??= "-Clinker=clang";
      }
    }
    const cwd = path.join(repoRoot, workspace);
    const base = ["nextest", "run", "-p", pkg, "-E", expr, "--color", "never"];
    say(`\n== Rust ${pkg} (${files.join(", ")})${env.AVA1_CTEST_SANITIZE ? ", ASan + UBSan" : ""}\n   filter: ${expr}`);
    const build = spawnSync("cargo", [...base, "--no-run"], { cwd, env, encoding: "utf8", maxBuffer: 256 << 20 });
    if (build.status !== 0) {
      const out = `${build.stdout}${build.stderr}`;
      // A C compiler's message sits far above cargo's last lines: keep those lines too.
      const cErrors = out.split("\n").filter((l) => /\.(c|h):\d+:\d+: (fatal )?error|error: /.test(l)).slice(0, 20).join("\n");
      problems.push(`${pkg}: the tests did not build:\n${cErrors ? `${cErrors}\n...\n` : ""}${out.slice(-3000)}`);
      continue;
    }
    // RAR tests run the separate ps5upload-unrar program from target/<profile> (rar_helper.rs
    // helper_path). A whole-workspace test run builds it; a -p run of one package does not, and
    // every RAR test then fails on "ps5upload-unrar is missing". Build it beside the tests.
    if (workspace === "engine" && (pkg === "ps5upload-core" || pkg === "ps5upload-engine")) {
      const unrar = spawnSync("cargo", ["build", "-p", "ps5upload-unrar"], { cwd, env, encoding: "utf8", maxBuffer: 256 << 20 });
      if (unrar.status !== 0) notes.push(`ps5upload-unrar did not build; RAR tests may fail:\n${`${unrar.stdout}${unrar.stderr}`.slice(-1500)}`);
    }
    const args = [...base, "--retries", "0", "--no-fail-fast", "--status-level", "all", "--final-status-level", "none", "--hide-progress-bar"];
    let empty = false;
    stress(pkg, opts, problems, notes, (condition, timeoutSec) => {
      const [bin, argv] = niced(condition, "cargo", args);
      const r = spawnSync(bin, argv, { cwd, env, encoding: "utf8", maxBuffer: 256 << 20, timeout: timeoutSec * 1000, killSignal: "SIGKILL" });
      // Killed at the set's time limit: the tests that had answered say nothing about the one
      // still running, so the round is not counted (as for C).
      if (r.error?.code === "ETIMEDOUT") return "cut";
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      const results = parseNextest(out);
      if (results.length === 0) {
        if (r.status === 0 || /no tests to run/i.test(out)) {
          empty = true;
          return "stop";
        }
        tally.add(`${pkg} (the run)`, false, condition);
        keepLog(`${pkg} (the run)`, out);
        return "failed";
      }
      for (const { name, passed } of results) {
        tally.add(name, passed, condition);
        if (!passed) keepLog(name, out);
      }
      return results.every((x) => x.passed) ? undefined : "failed";
    });
    if (empty) notes.push(`${pkg}: the filter matched no tests (${files.join(", ")})`);
  }
}

function runVitest(files, opts, tally, problems, notes) {
  if (files.length === 0) return;
  const client = path.join(repoRoot, "client");
  const vitest = path.join(client, "node_modules", "vitest", "vitest.mjs");
  if (!fs.existsSync(vitest)) {
    problems.push("vitest: client/node_modules is missing (cd client && npm ci --ignore-scripts)");
    return;
  }
  const rel = files.map((f) => path.relative("client", f));
  say(`\n== vitest ${rel.join(", ")}`);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stress-vitest-"));
  const report = path.join(outDir, "report.json");
  try {
    stress("vitest", opts, problems, notes, (condition, timeoutSec) => {
      fs.rmSync(report, { force: true });
      const [bin, argv] = niced(condition, process.execPath, [vitest, "run", "--reporter=json", `--outputFile=${report}`, ...rel]);
      const r = spawnSync(bin, argv, {
        cwd: client,
        encoding: "utf8",
        maxBuffer: 256 << 20,
        timeout: timeoutSec * 1000,
        killSignal: "SIGKILL",
        env: { ...process.env, CI: "1" },
      });
      if (r.error?.code === "ETIMEDOUT") return "cut";
      let results = [];
      try {
        results = parseVitestJson(JSON.parse(fs.readFileSync(report, "utf8")), client);
      } catch {
        results = [];
      }
      if (results.length === 0) {
        tally.add("vitest (the run)", false, condition);
        keepLog("vitest (the run)", `${r.stdout}${r.stderr}`);
        return "failed";
      }
      for (const { name, passed } of results) {
        tally.add(`client/${name}`, passed, condition);
        if (!passed) keepLog(`client/${name}`, `${r.stdout}${r.stderr}`);
      }
      return results.every((x) => x.passed) ? undefined : "failed";
    });
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

export function report(tally, problems, notes) {
  const rows = [...tally.tests.entries()];
  const bad = rows.filter(([, t]) => verdict(t) !== "ok");
  say("\n== Stress result");
  if (rows.length) {
    const w = Math.min(100, Math.max(...rows.map(([n]) => n.length)));
    say(`${"test".padEnd(w)}  runs  failed  verdict  failed by condition`);
    for (const [name, t] of rows.sort(([a], [b]) => a.localeCompare(b))) {
      say(
        `${name.padEnd(w)}  ${String(t.runs).padStart(4)}  ${String(t.failed).padStart(6)}  ${verdict(t).padEnd(7)}  ${byCondition(t)}`,
      );
    }
  }
  for (const n of notes) say(`note: ${n}`);
  for (const [name, file] of savedLogs) {
    say(`first failure of ${name}: ${file}`);
    // In the log too: on CI the file is gone with the machine.
    if (process.env.CI) {
      try {
        const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
        say(lines.slice(-60).map((l) => `    ${l.slice(0, 400)}`).join("\n"));
      } catch {
        // Only a help for reading; the verdict stands without it.
      }
    }
  }
  for (const p of problems) say(`\nPROBLEM: ${p}`);
  if (bad.length || problems.length) {
    say(`\nstress-new-tests: FAILED (${bad.length} test(s) did not pass every run${problems.length ? `, ${problems.length} problem(s)` : ""})`);
    for (const [name, t] of bad) say(`  ${verdict(t)}  ${name}: failed ${t.failed} of ${t.runs} (${byCondition(t)})`);
    return 1;
  }
  // Only reached with tests picked (main answers "no new or changed tests" itself): with none
  // counted, every picked set was left out or matched nothing, as the notes say.
  say(rows.length ? `\nstress-new-tests: every test passed all of its runs` : "\nstress-new-tests: no test was run (see the notes)");
  return 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const p = plan(opts);
  p.c = shardOf(p.c, opts.shard);
  p.rust = new Map(shardOf([...p.rust], opts.shard));
  p.vitest = shardOf(p.vitest, opts.shard);
  const any = p.c.length + p.rust.size + p.vitest.length > 0;
  if (opts.list) {
    // With --github-output, stdout is only key=value lines (it is appended to $GITHUB_OUTPUT).
    const show = opts.githubOutput ? (l) => process.stderr.write(`${l}\n`) : say;
    for (const f of p.c) show(`c       ${f}`);
    for (const g of p.rust.values()) show(`rust    ${g.pkg}: ${g.files.join(", ")}`);
    for (const f of p.vitest) show(`vitest  ${f}`);
    for (const n of p.notes) show(`note: ${n}`);
    if (!any) show("no new or changed tests");
    if (opts.githubOutput) {
      say(`ctest=${[...p.rust.values()].some((g) => g.pkg === "ps5upload-ctest")}`);
      say(`c=${p.c.length > 0}`);
      say(`rust=${p.rust.size > 0}`);
      say(`vitest=${p.vitest.length > 0}`);
      say(`any=${any}`);
    }
    return 0;
  }
  if (!any) {
    for (const n of p.notes) say(`note: ${n}`);
    say("stress-new-tests: no new or changed tests to stress");
    return 0;
  }
  say(`stress-new-tests: ${opts.runs} runs a test, split over ${opts.load.join(", ")}${opts.load.includes("busy") ? ` (${opts.loadProcs} busy loops)` : ""}, budget ${opts.budget}s a set`);
  const tally = new Tally();
  const problems = [];
  const notes = [...p.notes];
  runC(p.c, opts, tally, problems, notes);
  runRust(p.rust, opts, tally, problems, notes);
  runVitest(p.vitest, opts, tally, problems, notes);
  return report(tally, problems, notes);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = main();
}
