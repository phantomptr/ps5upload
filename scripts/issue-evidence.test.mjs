import assert from "node:assert/strict";
import { test } from "node:test";

import { askComment, assess, ASK_MARK } from "./issue-evidence.mjs";

const FORM = (over = {}) =>
  [
    "### Where in the app?",
    "",
    "Files (browse, copy, move, delete, mount)",
    "",
    "### What happened, and what did you expect?",
    "",
    over.what ??
      "When I copy a folder from the M.2 drive to the USB drive the copy stops at 40% and the app says the PS5 went away.",
    "",
    "### PS5Upload version",
    "",
    over.version ?? "13.0.4",
    "",
    "### Bug report zip",
    "",
    over.zip ?? "_No response_",
    "",
    "### Logs (if you have no bug report zip)",
    "",
    over.logs ?? "_No response_",
  ].join("\n");

const ZIP = "[ps5upload-report.zip](https://github.com/user-attachments/files/123456/ps5upload-report.zip)";
const IMG = '<img width="1122" height="375" alt="x" src="https://github.com/user-attachments/assets/a76faf09-383d" />';

test("a form with the zip is enough", () => {
  assert.deepEqual(assess({ body: FORM({ zip: ZIP }), labels: ["bug"] }), {
    check: true,
    enough: true,
    missing: [],
  });
});

test("a form with a screenshot is enough", () => {
  assert.equal(assess({ body: FORM({ zip: IMG }), labels: ["bug"] }).enough, true);
});

test("a form with pasted log lines is enough", () => {
  const logs = "```shell\n12:01:02 copy started\n12:01:09 error: peer closed\n12:01:09 job failed\n```";
  assert.equal(assess({ body: FORM({ logs }), labels: ["bug"] }).enough, true);
});

test("a form with nothing attached is missing evidence only", () => {
  assert.deepEqual(assess({ body: FORM(), labels: ["bug"] }).missing, ["evidence"]);
});

test("a one-line issue with a picture and no version is not enough", () => {
  const body = `dear phantom . after 7 hours convert i get error on verify ... there is any way to resume progress\n\n${IMG}`;
  const r = assess({ body, labels: [] });
  assert.equal(r.check, true);
  assert.deepEqual(r.missing, ["version"]);
});

test("a title-only issue is missing everything", () => {
  assert.deepEqual(assess({ body: "", labels: ["bug"] }).missing, ["description", "version", "evidence"]);
  assert.deepEqual(assess({ body: null, labels: [] }).missing, ["description", "version", "evidence"]);
});

test("the author's later comments complete a report", () => {
  const r = assess({ body: FORM({ version: "_No response_" }), labels: ["bug"], authorComments: [`13.0.4 ${ZIP}`] });
  assert.equal(r.enough, true);
});

test("an empty version field is not rescued by a firmware number", () => {
  const body = FORM({ version: "_No response_", zip: ZIP }) + "\n\n### PS5 firmware\n\n13.60";
  assert.deepEqual(assess({ body, labels: ["bug"] }).missing, ["version"]);
});

test("feature requests and translations are never checked", () => {
  assert.equal(assess({ body: "", labels: ["enhancement"] }).check, false);
  assert.equal(assess({ body: "### What would you like to do?\n\nx", labels: [] }).check, false);
  assert.equal(assess({ body: "", labels: ["Translation"] }).check, false);
});

test("a Chinese description counts by characters", () => {
  const body = `畅玩连接自己的PS5，第7步配对无法配对，提示PS5拒绝了配对，版本 13.0.3\n\n${IMG}`;
  assert.equal(assess({ body, labels: ["bug"] }).enough, true);
});

test("a hidden HTML comment cannot fake evidence", () => {
  const body = FORM({ zip: `<!-- ${ZIP} -->` });
  assert.deepEqual(assess({ body, labels: ["bug"] }).missing, ["evidence"]);
});

test("the ask lists only what is missing and carries its marker", () => {
  const c = askComment(["version"]);
  assert.ok(c.startsWith(ASK_MARK));
  assert.match(c, /PS5Upload version/);
  assert.doesNotMatch(c, /\*\*What happened\*\*/);
  assert.match(c, /reopens by itself/);
});
