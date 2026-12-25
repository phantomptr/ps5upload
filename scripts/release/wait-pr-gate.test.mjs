// scripts/release/wait-pr-gate.sh and release-channel.sh against a fake `gh`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodeTest from "node:test";

const test = process.platform === "win32" ? (name, fn) => nodeTest(name, { skip: "needs a POSIX shell's fake gh" }, fn) : nodeTest;
const SHA = "b".repeat(40);

// Answers by the first line of answers.txt whose left side is in the call: "<part of the call>\t<exit>\t<text>".
const FAKE_GH = `#!/usr/bin/env bash
while IFS=$'\\t' read -r part code text; do
  if [[ "$*" == *"$part"* ]]; then
    if [ "$code" = 0 ]; then
      filter=""; while [ $# -gt 0 ]; do [ "$1" = --jq ] && filter="$2"; shift; done
      if [ -n "$filter" ]; then jq -r "$filter" <<<"$text"; else printf '%s\\n' "$text"; fi
    else echo "$text" >&2; fi
    exit "$code"
  fi
done < "$FAKE_ANSWERS"
echo "fake gh: unexpected $*" >&2; exit 1
`;

function run(script, args, answers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wait-pr-gate-"));
  try {
    fs.writeFileSync(path.join(dir, "gh"), FAKE_GH, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "answers.txt"), answers.map((a) => `${a.join("\t")}\n`).join(""));
    const r = spawnSync("bash", [path.join(import.meta.dirname, script), ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        FAKE_ANSWERS: path.join(dir, "answers.txt"),
        GITHUB_REPOSITORY: "o/r",
        WAIT_PR_GATE_POLL: "1",
        RELEASE_CHANNEL_POLL: "0",
      },
    });
    return { status: r.status, out: r.stdout, all: r.stdout + r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const prChecks = (bucket) => ["pr checks", 0, JSON.stringify([{ name: "PR gate", bucket, state: bucket, workflow: "ci", link: "l" }])];
const own = (...runs) => [`commits/${SHA}/check-runs`, 0, JSON.stringify({ check_runs: runs })];
const gate = (answers, args = ["--sha", SHA]) => run("wait-pr-gate.sh", ["1", "--timeout-min", "0", ...args], answers);

test("a pass of the commit itself is a pass", () => {
  assert.equal(gate([prChecks("pass"), own({ started_at: "2", conclusion: "success" })]).status, 0);
});

test("a pass that belongs to the commit before is not one", () => {
  for (const runs of [[], [{ started_at: "2", conclusion: null }]]) {
    const r = gate([prChecks("pass"), own(...runs)]);
    assert.equal(r.status, 2, r.all);
    assert.match(r.all, /not for bbbbbbbbb yet/);
  }
});

test("a failure of the commit before is not this one's, and its own newest run decides", () => {
  assert.equal(gate([prChecks("fail"), own()]).status, 2);
  assert.equal(gate([prChecks("fail"), own({ started_at: "1", conclusion: "success" }, { started_at: "2", conclusion: "failure" })]).status, 1);
});

test("no answer about the commit is not a pass", () => {
  assert.equal(gate([prChecks("pass"), ["check-runs", 1, "HTTP 502"]]).status, 2);
});

test("without --sha the pull request's answer counts, as before", () => {
  assert.equal(gate([prChecks("pass")], []).status, 0);
});

const channel = (full, answers) => run("release-channel.sh", ["v14.0.3", full], answers);
const TAG = "releases/tags/v14.0.3";
const missing = (part) => [part, 1, "gh: Not Found (HTTP 404)"];

test("a new release, or one that is a pre-release, is published as a pre-release", () => {
  for (const a of [missing(TAG), [TAG, 0, '{"prerelease":true}']]) {
    assert.equal(channel("false", [a]).out, "prerelease=true\nmake_latest=legacy\n");
  }
});

test("a re-run after the promotion keeps the release promoted", () => {
  const r = channel("false", [[TAG, 0, '{"prerelease":false}'], ["releases/latest", 0, '{"tag_name":"v14.0.3"}']]);
  assert.equal(r.out, "prerelease=false\nmake_latest=true\n");
});

test("latest never moves back to an older version", () => {
  assert.equal(channel("true", [["releases/latest", 0, '{"tag_name":"v14.1.0"}']]).out, "prerelease=false\nmake_latest=false\n");
  assert.equal(channel("true", [["releases/latest", 0, '{"tag_name":"v14.0.2"}']]).out, "prerelease=false\nmake_latest=true\n");
  assert.equal(channel("true", [missing("releases/latest")]).out, "prerelease=false\nmake_latest=true\n");
});

test("a lookup that fails publishes nothing", () => {
  const r = channel("false", [[TAG, 1, "HTTP 502"]]);
  assert.equal(r.status, 1, r.all);
  assert.equal(r.out, "");
});
