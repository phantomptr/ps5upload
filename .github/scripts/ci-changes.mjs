#!/usr/bin/env node
// Which `ci` lanes a change needs (engine-ci.yml's `changes` job, and the PR gate that checks the
// lanes it ran). Reads the changed paths, one per line, on stdin; prints `lane=true|false` lines
// for $GITHUB_OUTPUT.
//
//   git diff --name-only BASE HEAD | node .github/scripts/ci-changes.mjs
//   node .github/scripts/ci-changes.mjs --all       every lane (push to main, dispatch, schedule)
//
// The rule that keeps a skip honest: a path no rule below names runs EVERY lane, and so does an
// empty or unreadable change list. A rule is only a promise that the path cannot affect the lanes
// it leaves out; when a test starts reading a file from another part of the tree (client tests
// read engine sources, the engine embeds API.md and payload/include/config.h), the rule for that
// file must name the reader's lane too. Pushes to main run every lane, so a rule that is too
// narrow shows up there, on the next commit, rather than in a release.

/** Every lane, and the ci jobs it runs. */
export const LANES = {
  engine: "rust (engine workspace), rust tests, go live, engine targets, ava1",
  hub: "rust hub (only when the engine lane is off; that lane tests the hub too)",
  ctest: "payload C over AVA1, and its sanitized run",
  payload: "payload ELF and its host self-tests",
  client: "client (ts + vite), client browser tests (3 shards)",
  docs: "docs: the tests that read the bundled FAQ and changelog (only when the client lane is off)",
  desktop: "rust desktop (3 OS)",
  android: "android (apk build)",
  scripts: "repo scripts on macOS and Windows (Ubuntu always runs)",
  play: "PS5Upload Play (apps/play: the native PS5 app, built in Docker)",
};

const ALL = Object.keys(LANES);
const RUST_USERS = ["engine", "client", "desktop", "android"];

// First match wins. `lanes: ALL` is a path everything can depend on.
// Patterns: a trailing `/**` is a directory prefix, `*` matches within one path segment.
export const RULES = [
  // The pipeline itself and what every build resolves through.
  { pattern: ".github/workflows/**", lanes: ALL },
  { pattern: ".github/scripts/**", lanes: ALL },
  { pattern: ".github/actions/**", lanes: ALL },
  { pattern: "engine/Cargo.lock", lanes: ALL },
  { pattern: "engine/Cargo.toml", lanes: ALL },
  { pattern: "client/src-tauri/Cargo.lock", lanes: ALL },
  { pattern: "client/package-lock.json", lanes: ALL },
  { pattern: "client/package.json", lanes: ALL },
  { pattern: "package.json", lanes: ALL },
  { pattern: "package-lock.json", lanes: ALL },
  { pattern: "Makefile", lanes: ALL },
  { pattern: "VERSION", lanes: ALL },
  { pattern: ".gitmodules", lanes: ALL },
  { pattern: ".gitattributes", lanes: ALL },
  { pattern: ".cargo/**", lanes: ALL },
  { pattern: "rust-toolchain.toml", lanes: ALL },
  { pattern: "third_party/**", lanes: ALL },
  // The AVA1 schema generates C, Rust and the client's codecs.
  { pattern: "protocol/**", lanes: ALL },
  // Embedded by the core crate and the desktop app, and version-checked by the engine's tests.
  { pattern: "payload/installer/**", lanes: ALL },
  { pattern: "payload/include/config.h", lanes: ALL },

  // Workflow-only metadata that no job reads.
  { pattern: ".github/ISSUE_TEMPLATE/**", lanes: [] },
  { pattern: ".github/PULL_REQUEST_TEMPLATE.md", lanes: [] },
  { pattern: ".github/CODE_REVIEW_CHECKLIST.md", lanes: [] },
  { pattern: ".github/CODEOWNERS", lanes: [] },
  { pattern: ".github/FUNDING.yml", lanes: [] },
  { pattern: ".github/dependabot.yml", lanes: [] },
  // Read by the codeql workflow only.
  { pattern: ".github/codeql/**", lanes: [] },

  // PS5Upload Play, the native PS5 app: its own Docker build. The engine embeds the zip only
  // when one was built (release builds), so no other lane reads these files; version-sync, which
  // always runs, checks its param.json against VERSION.
  { pattern: "apps/play/**", lanes: ["play"] },
  { pattern: "scripts/check-play-version*", lanes: ["play", "scripts"] },

  // The Play Together hub stands alone: no workspace crate depends on it and it on none.
  { pattern: "engine/crates/ps5upload-hub/**", lanes: ["hub"] },
  // The C interop suite: its crate, and the two crates it builds on.
  { pattern: "engine/crates/ps5upload-ctest/**", lanes: ["engine", "ctest"] },
  { pattern: "engine/crates/ps5upload-core/**", lanes: [...RUST_USERS, "ctest"] },
  { pattern: "engine/crates/ps5upload-ava1/**", lanes: [...RUST_USERS, "ctest"] },
  // The console converter (payload/convert builds it into the helper, in the payload job) and
  // the crates it links.
  { pattern: "engine/crates/ps5upload-convert/**", lanes: [...RUST_USERS, "payload"] },
  { pattern: "engine/crates/ps5upload-convert-core/**", lanes: [...RUST_USERS, "payload"] },
  { pattern: "engine/crates/ps5upload-archive/**", lanes: [...RUST_USERS, "payload"] },
  { pattern: "engine/crates/ps5-dump-forge-*/**", lanes: [...RUST_USERS, "payload"] },
  { pattern: "engine/crates/ps5upload-fpkg/**", lanes: [...RUST_USERS, "payload"] },
  { pattern: "engine/crates/ps5upload-pkg/**", lanes: [...RUST_USERS, "payload"] },
  // The rest of the engine workspace. The desktop and Android apps link the engine, and the
  // client's tests read engine sources and the pages the engine embeds.
  { pattern: "engine/**", lanes: RUST_USERS },
  // Embedded by the engine (its MCP resources).
  { pattern: "API.md", lanes: RUST_USERS },
  { pattern: "AUTOMATION.md", lanes: RUST_USERS },
  { pattern: "MCP.md", lanes: RUST_USERS },

  // The engine's tests read payload headers; the ctest crate compiles payload C.
  { pattern: "payload/include/**", lanes: ["payload", "ctest", "engine"] },
  // A client test reads its limits.
  { pattern: "payload/src/backup.c", lanes: ["payload", "ctest", "client"] },
  { pattern: "payload/**", lanes: ["payload", "ctest"] },
  // The tailnet core: the helper links it (payload), and so does the engine (ps5upload-tailnet).
  // PS5Upload Play compiles its TLS roots from tailnet/src (apps/play/Makefile, TLS_INC).
  { pattern: "tailnet/**", lanes: ["payload", "engine", "desktop", "android", "play"] },

  // Written from the engine's typed API bodies (api_types.rs); the engine's tests check it is fresh.
  { pattern: "client/src/api/generated/**", lanes: ["client", "android", "payload", "engine"] },
  // The desktop shell; Android builds the same crate, and the client's tests read its CSP
  // (tauri.conf.json) and its commands (browserInvokeCoverage, bgWork).
  { pattern: "client/src-tauri/**", lanes: ["desktop", "android", "client"] },
  // The front end. Android bundles it; the payload embeds the console page built from it.
  { pattern: "client/**", lanes: ["client", "android", "payload"] },
  // Bundled into the app (What's new, FAQ) and read by a few client tests: FAQ.md's grammar and
  // anchors (MarkdownView, faqDoc, faqSiteParity, installErrorDoc tests), the changelog's
  // (changelogDoc.test.ts), and the What's new screen in the browser tests
  // (e2e/bundled-docs.spec.ts looks for a version heading among the newest 20 sections). The
  // `docs` job runs exactly those; a change to code as well turns on the full client lane.
  { pattern: "FAQ.md", lanes: ["docs"] },
  { pattern: "CHANGELOG.md", lanes: ["docs"] },
  // The site's guest and pad pages are the engine's, byte for byte (check-embedded-pages.mjs).
  { pattern: "site/join/**", lanes: ["client"] },
  { pattern: "site/pad/**", lanes: ["client"] },
  // The Rooms page is built from client/src/rooms and checked the same way.
  { pattern: "site/rooms/**", lanes: ["client"] },
  // The engine's built-in hub serves the Share page (builtin_hub.rs embeds it and tests it).
  { pattern: "site/share/**", lanes: ["engine"] },
  // So are the Play page (built from client/src/playpage, checked like the Rooms page) and the
  // addresses /me and /car.
  { pattern: "site/play/**", lanes: ["client", "engine"] },
  { pattern: "site/me/**", lanes: ["engine"] },
  { pattern: "site/car/**", lanes: ["engine"] },
  // The website and its scripts: version-sync runs site-i18n.mjs on every change.
  { pattern: "site/**", lanes: [] },
  { pattern: "scripts/site-*", lanes: ["scripts"] },
  { pattern: "scripts/i18n-*", lanes: ["client", "scripts"] },
  // Other scripts feed specific jobs (payload toolchain, Android patching, release checks):
  // everything, rather than a list that drifts.
  { pattern: "scripts/**", lanes: ALL },
  { pattern: "bench/**", lanes: ["scripts"] },
  { pattern: "tests/**", lanes: ["scripts"] },

  // Words only.
  { pattern: "*.md", lanes: [] },
  { pattern: "**/README.md", lanes: [] },
];

// Paths that may hold a test the stress gate runs (scripts/stress-new-tests.mjs picks the exact
// tests from the diff; this only decides whether its job starts). Not a lane: an unreadable change
// list or a push to main leaves it off, since the gate is about what a PR adds.
const STRESS_CANDIDATE = [
  /^payload\/tests\/[^/]+\.c$/,
  /^engine\/crates\/[^/]+\/(?:src|tests)\/.+\.rs$/,
  /^client\/(?!e2e\/|src-tauri\/).+\.test\.tsx?$/,
];

/** True when a changed path may hold a test for the stress gate. */
export function stressCandidate(file) {
  return STRESS_CANDIDATE.some((re) => re.test(file));
}

function toRegex(pattern) {
  if (pattern.startsWith("**/")) {
    const rest = pattern.slice(3).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
    return new RegExp(`^(?:.*/)?${rest}$`);
  }
  if (pattern.endsWith("/**")) {
    const dir = pattern
      .slice(0, -3)
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, "[^/]*");
    return new RegExp(`^${dir}/`);
  }
  const body = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${body}$`);
}

const COMPILED = RULES.map((r) => ({ ...r, re: toRegex(r.pattern) }));

/** The rule a path falls under, or null (then it runs every lane). */
export function ruleFor(file) {
  return COMPILED.find((r) => r.re.test(file)) ?? null;
}

/**
 * Lanes for a list of changed paths. `why` names, per lane, the first path that turned it on.
 * No paths at all (an unreadable diff) is treated as "everything changed".
 */
export function classify(files) {
  const lanes = Object.fromEntries(ALL.map((l) => [l, false]));
  const why = {};
  const list = files.map((f) => f.trim()).filter(Boolean);
  const on = (lane, file) => {
    if (!lanes[lane]) why[lane] = file;
    lanes[lane] = true;
  };
  if (list.length === 0) {
    for (const l of ALL) on(l, "(no change list: run everything)");
  }
  for (const file of list) {
    // Script syntax and the LICENSE text are checked repo-wide by check-scripts.mjs.
    if (/\.(m?js|cjs|sh|py|ps1)$/i.test(file) || file === "LICENSE") on("scripts", file);
    const rule = ruleFor(file);
    const targets = rule ? rule.lanes : ALL;
    for (const l of targets) on(l, rule ? file : `${file} (no rule: run everything)`);
  }
  const newTests = list.some(stressCandidate);
  return { lanes, why, all: ALL.every((l) => lanes[l]), newTests };
}

/** The `$GITHUB_OUTPUT` lines for a result. */
export function outputLines({ lanes, all, newTests = false }) {
  const out = ALL.map((l) => `${l}=${lanes[l]}`);
  // The hub has its own short job only when the engine lane, which tests it too, is off.
  out.push(`hub_only=${lanes.hub && !lanes.engine}`);
  // The docs job runs a subset of the client lane's tests: only when that lane is off.
  out.push(`docs_only=${lanes.docs && !lanes.client}`);
  out.push(`all=${all}`);
  // The stress gate's job (stress-new-tests): a PR that adds or changes a test.
  out.push(`new_tests=${newTests}`);
  return out;
}

/** Every lane off: main's push of files that a pull request's run has just tested. */
export function noLanes() {
  return { lanes: Object.fromEntries(ALL.map((l) => [l, false])), why: {}, all: false, newTests: false };
}

async function main() {
  if (process.argv.includes("--none")) {
    for (const line of outputLines(noLanes())) process.stdout.write(`${line}\n`);
    return;
  }
  let files = [];
  if (!process.argv.includes("--all")) {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    files = input.split("\n");
  }
  const result = classify(files);
  for (const line of outputLines(result)) process.stdout.write(`${line}\n`);
  for (const l of ALL) {
    process.stderr.write(`${result.lanes[l] ? "run " : "skip"}  ${l.padEnd(8)} ${result.why[l] ?? ""}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("ci-changes.mjs")) {
  await main();
}
