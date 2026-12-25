// A phone build that fails, or that GitHub never finds a runner for, neither holds up the release
// nor stays missing: publish.yml publishes without it and asks for another try by itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = (name) =>
  readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8")
    // Git for Windows checks these files out with CRLF.
    .replace(/\r\n/g, "\n");
const publish = workflow("publish.yml");

/** The text of one job of publish.yml. */
function job(name) {
  const start = publish.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `no job ${name}`);
  const rest = publish.slice(start + 1);
  const end = rest.slice(1).search(/\n  [a-z][a-z-]*:\n/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

/** The job's own `if:`, on one line. */
function condition(name) {
  const found = job(name).match(/\n    if: (?:>-\n\s+)?(\$\{\{[\s\S]*?\}\})/);
  assert.ok(found, `${name} has no if:`);
  return found[1].replace(/\s+/g, " ");
}

for (const name of ["build-android", "build-ios"]) {
  test(`${name}: a build that says nothing counts as missing`, () => {
    const text = job(name);
    assert.match(text, /\n    continue-on-error: true\n/);
    assert.match(text, /built: \$\{\{ steps\.built\.outputs\.built \}\}/);
    // Said after the real work: only the warning for a failed build comes later.
    const after = text.slice(text.indexOf("id: built"));
    assert.equal(after.match(/- (name|uses|run):/g)?.length, 1);
    assert.match(after, /if: failure\(\)/);
    assert.ok(condition("retry-failed").includes(`needs.${name}.outputs.built != 'true'`));
  });
}

test("create-release waits only for the helper and the desktop builds to pass", () => {
  const when = condition("create-release");
  assert.match(when, /!cancelled\(\)/);
  assert.deepEqual(
    [...when.matchAll(/needs\.([a-z-]+)\.result == 'success'/g)].map((m) => m[1]),
    ["build-payload", "build-client"],
  );
  assert.match(when, /inputs\.trial != 'true'/);
});

test("the website is refreshed for every published release", () => {
  assert.equal(
    condition("refresh-site"),
    "${{ !cancelled() && needs.create-release.result == 'success' }}",
  );
});

test("rerun-failed counts a job that never got a runner", () => {
  assert.match(workflow("rerun-failed.yml"), /\.conclusion == "cancelled"/);
});
