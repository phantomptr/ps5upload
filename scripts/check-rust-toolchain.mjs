#!/usr/bin/env node
// The Rust toolchain is pinned in rust-toolchain.toml (repository root). The CI steps that install
// Rust name the same version, so the toolchain they install is the one the file selects, and the
// `rust:` Docker images build with the same minor release. This gate fails when they drift.
//
//   node scripts/check-rust-toolchain.mjs
//
// Checked: every `dtolnay/rust-toolchain` step in .github/workflows (its `toolchain:` must equal
// the file's channel exactly) and every `FROM rust:<version>` in a tracked Dockerfile (same
// major.minor; a patch release of the image may lead or trail the pin by a few days, as Dependabot
// proposes it). Nightly steps (fuzzing) and `rust:1`-style floating tags in dev scripts are not
// Dockerfiles or toolchain steps, so they are not checked.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The `channel` of a rust-toolchain.toml, or null. */
export function toolchainChannel(text) {
  const m = /^\s*channel\s*=\s*"([^"]+)"/m.exec(text);
  return m ? m[1] : null;
}

/** `toolchain:` values of the dtolnay/rust-toolchain steps in a workflow, with their line. */
export function workflowToolchains(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/uses:\s*dtolnay\/rust-toolchain@/.test(lines[i])) continue;
    const indent = lines[i].search(/\S/);
    let found = null;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === "") continue;
      // The next step (or anything less indented than the step's body) ends this one.
      if (l.search(/\S/) <= indent - 2 || /^\s*- /.test(l)) break;
      const m = /^\s*toolchain:\s*['"]?([^'"\s#]+)/.exec(l);
      if (m) {
        found = m[1];
        break;
      }
    }
    out.push({ line: i + 1, toolchain: found });
  }
  return out;
}

/** Versions of `FROM rust:<version>...` lines in a Dockerfile, with their line. */
export function dockerRustVersions(text) {
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    const m = /^\s*FROM\s+(?:docker\.io\/library\/)?rust:(\d+\.\d+(?:\.\d+)?)/i.exec(l);
    if (m) out.push({ line: i + 1, version: m[1] });
  });
  return out;
}

const minor = (v) => v.split(".").slice(0, 2).join(".");

function tracked(pattern) {
  const res = spawnSync("git", ["ls-files", "--", pattern], { cwd: repoRoot, encoding: "utf8" });
  if (res.status !== 0) throw new Error(res.stderr || "git ls-files failed");
  return res.stdout.split("\n").filter(Boolean);
}

function main() {
  const channel = toolchainChannel(fs.readFileSync(path.join(repoRoot, "rust-toolchain.toml"), "utf8"));
  if (!channel || !/^\d+\.\d+\.\d+$/.test(channel)) {
    console.error(`rust-toolchain.toml: channel must be an exact release (like 1.100.1), got ${channel}`);
    process.exit(1);
  }
  const problems = [];
  let steps = 0;
  for (const f of tracked(".github/workflows/*.yml")) {
    for (const s of workflowToolchains(fs.readFileSync(path.join(repoRoot, f), "utf8"))) {
      steps++;
      if (s.toolchain === "nightly" || s.toolchain?.startsWith("nightly-")) continue;
      if (s.toolchain !== channel) {
        problems.push(`${f}:${s.line}: dtolnay/rust-toolchain installs ${s.toolchain ?? "(no toolchain:)"}, rust-toolchain.toml pins ${channel}`);
      }
    }
  }
  let images = 0;
  for (const f of tracked("*Dockerfile*")) {
    for (const d of dockerRustVersions(fs.readFileSync(path.join(repoRoot, f), "utf8"))) {
      images++;
      if (minor(d.version) !== minor(channel)) {
        problems.push(`${f}:${d.line}: FROM rust:${d.version}, rust-toolchain.toml pins ${channel} (move them to the same ${minor(channel)}.x or bump the pin)`);
      }
    }
  }
  if (problems.length) {
    for (const p of problems) console.error(p);
    console.error("See RELEASING.md, \"Rust toolchain\".");
    process.exit(1);
  }
  console.log(`rust ${channel}: ${steps} CI toolchain steps and ${images} Docker images agree with rust-toolchain.toml`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
