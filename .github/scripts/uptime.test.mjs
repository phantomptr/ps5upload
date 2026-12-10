import assert from "node:assert/strict";
import test from "node:test";
import { TARGETS, decide, openByTarget, titleOf } from "./uptime.mjs";

const up = { ok: true, detail: "HTTP 200" };
const down = { ok: false, detail: "no answer in 20 s" };
const all = (r) => Object.fromEntries(TARGETS.map((t) => [t.id, r]));

test("one failure is not an alert; the second in a row opens one issue", () => {
  let s = decide({}, { ...all(up), hub: down }, {});
  assert.equal(s.fails.hub, 1);
  assert.deepEqual(s.actions, []);
  s = decide(s.fails, { ...all(up), hub: down }, {});
  assert.equal(s.fails.hub, 2);
  assert.deepEqual(s.actions.map((a) => [a.type, a.target.id]), [["open", "hub"]]);
  // Still down with its issue open: nothing more.
  s = decide(s.fails, { ...all(up), hub: down }, { hub: 7 });
  assert.equal(s.fails.hub, 3);
  assert.deepEqual(s.actions, []);
});

test("a blip between failures starts the count again", () => {
  let s = decide({}, { ...all(up), site: down }, {});
  s = decide(s.fails, all(up), {});
  assert.equal(s.fails.site, 0);
  s = decide(s.fails, { ...all(up), site: down }, {});
  assert.deepEqual(s.actions, []);
});

test("back up: comment and close the open issue, once", () => {
  const s = decide({ hub: 5 }, all(up), { hub: 7 });
  assert.deepEqual(s.actions.map((a) => [a.type, a.issue]), [["close", 7]]);
  assert.equal(s.fails.hub, 0);
  assert.deepEqual(decide(s.fails, all(up), {}).actions, []);
});

test("each target on its own; a target not checked keeps its count", () => {
  const s = decide({ hub: 1, site: 1 }, { hub: down, "latest-json": up }, {});
  assert.deepEqual(s.fails, { hub: 2, site: 1, "latest-json": 0, ps5hub: 0 });
  assert.deepEqual(s.actions.map((a) => a.target.id), ["hub"]);
});

test("open issues are matched by exact title only", () => {
  const hub = TARGETS.find((t) => t.id === "hub");
  const issues = [
    { number: 3, state: "open", title: titleOf(hub) },
    { number: 4, state: "open", title: `${titleOf(hub)} (copy)` },
    { number: 5, state: "open", title: "Down: ps5upload.phantomptr.com", pull_request: {} },
  ];
  assert.deepEqual(openByTarget(issues), { hub: 3 });
});

test("the checks accept only the expected answers", () => {
  const [hub, site, latest] = TARGETS;
  assert.equal(hub.expect(200, "ok\n"), true);
  assert.equal(hub.expect(200, "<html>"), false);
  assert.equal(hub.expect(503, "ok"), false);
  assert.equal(site.expect(200, "<title>PS5Upload</title>"), true);
  assert.equal(site.expect(200, "Site not found"), false);
  const rel = (assets) => JSON.stringify({ assets });
  assert.equal(latest.expect(200, rel([{ name: "latest.json", state: "uploaded", size: 900 }])), true);
  assert.equal(latest.expect(200, rel([{ name: "latest.json", state: "new", size: 0 }])), false);
  assert.equal(latest.expect(200, rel([])), false);
  assert.equal(latest.expect(200, "not json"), false);
});
