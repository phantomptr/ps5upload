import assert from "node:assert/strict";
import { test } from "node:test";

import * as ev from "./issue-evidence.mjs";

const { askComment, assess, ASK_MARK, THANKS_MARK, NEEDS_INFO } = ev;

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
  const body = FORM({ version: "_No response_", zip: IMG }) + "\n\n### PS5 firmware\n\n13.60";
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

test("a version written with a v counts", () => {
  const body = `I'm on v13.0.4 and the copy from the M.2 drive to the USB drive stops at 40% every single time\n\n${IMG}`;
  assert.equal(assess({ body, labels: [] }).enough, true);
  assert.deepEqual(assess({ body: body.replace("v13.0.4", "v13"), labels: [] }).missing, ["version"]);
});

test("a version field with no number in it is completed by a comment", () => {
  const body = FORM({ version: "latest", zip: IMG });
  assert.deepEqual(assess({ body, labels: ["bug"] }).missing, ["version"]);
  assert.equal(assess({ body, labels: ["bug"], authorComments: ["It is 13.0.5"] }).enough, true);
  // Still not a firmware number.
  assert.deepEqual(assess({ body, labels: ["bug"], authorComments: ["firmware 13.60"] }).missing, ["version"]);
});

test("an IP address or a date is not a version", () => {
  const body = FORM({ version: "_No response_", zip: IMG, what: "The PS5 at 192.168.1.10 went away on 2026.11.28 while copying a folder to the USB drive." });
  assert.deepEqual(assess({ body, labels: ["bug"] }).missing, ["version"]);
});

test("a Thai description counts by characters", () => {
  const body = `คัดลอกโฟลเดอร์จากไดรฟ์ไปยังยูเอสบีแล้วหยุดที่สี่สิบเปอร์เซ็นต์ทุกครั้ง 13.0.4\n\n${IMG}`;
  assert.equal(assess({ body, labels: [] }).enough, true);
});

test("an old-style attachment link and a bare video link are evidence", () => {
  const video = "https://github.com/someone/ps5upload/assets/1234567/0a1b2c3d-aaaa-bbbb";
  assert.equal(assess({ body: FORM({ zip: video }), labels: ["bug"] }).enough, true);
  const txt = "[log.txt](https://github.com/someone/ps5upload/files/1234567/log.txt)";
  assert.equal(assess({ body: FORM({ zip: txt }), labels: ["bug"] }).enough, true);
});

test("an unclosed fence is not a log block", () => {
  assert.deepEqual(assess({ body: FORM({ logs: "```shell\none\ntwo\nthree" }), labels: ["bug"] }).missing, ["evidence"]);
});

test("the comment that completes a long thread is still read", () => {
  const filler = Array.from({ length: 60 }, () => "still broken ".repeat(1500));
  const r = assess({ body: FORM(), labels: ["bug"], authorComments: [...filler, ZIP] });
  assert.equal(r.enough, true);
});

test("text built to stall the patterns is read quickly", () => {
  const hostile = ["<a", "<!--", "![", "<img ", "![a](http://", "http://a", "```a", "[x](", "### "];
  const started = Date.now();
  for (const piece of hostile) {
    const body = piece.repeat(Math.floor(65_536 / piece.length));
    assess({ body, labels: [], authorComments: Array(100).fill(body) });
  }
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

// ── decide(): what the workflow does for one event ──────────────────────────────────────────

const STRANGER = { login: "reporter" };
const BOT = { login: "github-actions[bot]" };
const ISSUE = (over = {}) => ({
  state: "open",
  state_reason: null,
  user: STRANGER,
  author_association: "NONE",
  body: FORM(),
  labels: [{ name: "bug" }],
  ...over,
});
const CLOSED = (over = {}) =>
  ISSUE({ state: "closed", state_reason: "not_planned", labels: [{ name: "bug" }, { name: NEEDS_INFO }], ...over });
const ASKED = { user: BOT, body: askComment(["evidence"]) };

test("a new thin report is closed, a new complete one is left alone", () => {
  const thin = ev.decide({ opened: true, sender: "reporter", issue: ISSUE(), comments: [] });
  assert.equal(thin.do, "close");
  assert.deepEqual(thin.missing, ["evidence"]);
  const good = ev.decide({ opened: true, sender: "reporter", issue: ISSUE({ body: FORM({ zip: ZIP }) }), comments: [] });
  assert.equal(good.do, "nothing");
});

test("an open issue is never closed by a later edit or comment", () => {
  const r = ev.decide({ opened: false, sender: "reporter", issue: ISSUE(), comments: [] });
  assert.equal(r.do, "nothing");
});

test("a maintainer's issue is never touched", () => {
  for (const author_association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    assert.equal(ev.decide({ opened: true, sender: "reporter", issue: ISSUE({ author_association, body: "" }), comments: [] }).do, "nothing");
  }
});

test("a new issue someone already closed or already got the ask is left alone", () => {
  const closed = ISSUE({ state: "closed", state_reason: "completed" });
  assert.equal(ev.decide({ opened: true, sender: "reporter", issue: closed, comments: [] }).do, "nothing");
  assert.equal(ev.decide({ opened: true, sender: "reporter", issue: ISSUE(), comments: [ASKED] }).do, "nothing");
});

test("the author completing a closed report reopens it, by comment or by edit", () => {
  const byComment = ev.decide({
    opened: false,
    sender: "reporter",
    issue: CLOSED(),
    comments: [ASKED, { user: STRANGER, body: ZIP }],
  });
  assert.equal(byComment.do, "reopen");
  const byEdit = ev.decide({ opened: false, sender: "reporter", issue: CLOSED({ body: FORM({ zip: IMG }) }), comments: [ASKED] });
  assert.equal(byEdit.do, "reopen");
});

test("a comment that adds nothing leaves it closed, and says what is still missing", () => {
  const r = ev.decide({
    opened: false,
    sender: "reporter",
    issue: CLOSED(),
    comments: [ASKED, { user: STRANGER, body: "any news?" }],
  });
  assert.equal(r.do, "nothing");
  assert.deepEqual(r.missing, ["evidence"]);
});

test("someone else's zip or comment does not reopen it", () => {
  const comments = [ASKED, { user: { login: "passerby" }, body: ZIP }];
  assert.equal(ev.decide({ opened: false, sender: "passerby", issue: CLOSED(), comments }).do, "nothing");
  // Nor does the author's next comment count another person's attachment.
  assert.equal(ev.decide({ opened: false, sender: "reporter", issue: CLOSED(), comments }).do, "nothing");
});

test("an issue a maintainer closed as done stays closed, even with the label left on", () => {
  const done = CLOSED({ state_reason: "completed", body: FORM({ zip: ZIP }) });
  const r = ev.decide({ opened: false, sender: "reporter", issue: done, comments: [{ user: STRANGER, body: "thanks!" }] });
  assert.equal(r.do, "nothing");
});

test("an issue closed again by hand after it reopened stays closed", () => {
  const comments = [ASKED, { user: STRANGER, body: ZIP }, { user: BOT, body: ev.thanksComment() }, { user: STRANGER, body: "but why" }];
  assert.equal(ev.decide({ opened: false, sender: "reporter", issue: CLOSED(), comments }).do, "nothing");
});

test("the author writing our markers changes nothing", () => {
  // Faking the thanks marker does not block their own reopen; faking the ask does not stop the close.
  const comments = [ASKED, { user: STRANGER, body: `${THANKS_MARK} ${ZIP}` }];
  assert.equal(ev.decide({ opened: false, sender: "reporter", issue: CLOSED(), comments }).do, "reopen");
  const fresh = ev.decide({ opened: true, sender: "reporter", issue: ISSUE(), comments: [{ user: STRANGER, body: ASK_MARK }] });
  assert.equal(fresh.do, "close");
});

test("feature requests are not closed and a deleted account is skipped", () => {
  const feature = ISSUE({ body: "", labels: ["enhancement"] });
  assert.equal(ev.decide({ opened: true, sender: "reporter", issue: feature, comments: [] }).do, "nothing");
  assert.equal(ev.decide({ opened: true, sender: "x", issue: ISSUE({ user: null }), comments: [] }).do, "nothing");
});

// Owner's rule (2026-12): screenshots count. A closed report whose author adds only a picture, in a
// comment of its own or by editing the issue, reopens; so does one completed by an attached file.
test("an image-only comment reopens a report closed for missing evidence", () => {
  const r = ev.decide({ opened: false, sender: "reporter", issue: CLOSED(), comments: [ASKED, { user: STRANGER, body: IMG }] });
  assert.equal(r.do, "reopen");
  // A phone photo dropped as markdown counts the same.
  const md = "![IMG_2041](https://github.com/user-attachments/assets/0b7e4a2c-1f3d-4b5e-9c8a-77aa11bb22cc)";
  assert.equal(ev.decide({ opened: false, sender: "reporter", issue: CLOSED(), comments: [ASKED, { user: STRANGER, body: md }] }).do, "reopen");
});

test("an image added by editing the issue body reopens it", () => {
  const body = `${FORM()}\n\n${IMG}`;
  assert.equal(ev.decide({ opened: false, sender: "reporter", issue: CLOSED({ body }), comments: [ASKED] }).do, "reopen");
});

test("an attached zip or log file also answers the version", () => {
  const log = "[ps5upload-logs-2026-11-30.txt](https://github.com/user-attachments/files/35636846/ps5upload-logs-2026-11-30.txt)";
  for (const file of [ZIP, log]) {
    assert.deepEqual(assess({ body: FORM({ version: "_No response_", zip: file }), labels: ["bug"] }).missing, []);
  }
  // A screenshot alone does not: it rarely shows the version.
  assert.deepEqual(assess({ body: FORM({ version: "_No response_", zip: IMG }), labels: ["bug"] }).missing, ["version"]);
});

test("the ask says first that it closed by itself, why, and that it reopens by itself", () => {
  const c = askComment(["evidence"]);
  const [, first, , second] = c.split("\n");
  assert.match(first, /closed automatically because it has no bug report zip, logs or screenshots/);
  assert.match(second, /reopens by itself/);
  assert.match(second, /Nobody has looked at the bug or judged it/);
  assert.match(c, /On a phone:\*\* \*\*More › Bug report\*\*/);
  assert.match(c, /Can't make the zip\?/);
  assert.match(c, /Activity & Logs › Logs/);
  assert.match(c, /自动关闭/);
  // Two things missing: both named in the first line, evidence first.
  const two = askComment(["version", "evidence"]).split("\n")[1];
  assert.match(two, /no bug report zip, logs or screenshots and no PS5Upload version/);
});

test("a report that names the calls, files and values is evidence without a picture", () => {
  const body = [
    "### Summary",
    "`GET /api/ps5/app-icon` returns a truncated `image/png` when `icon0.png` is larger than 2 MiB. The body stops at exactly 2,097,152 bytes, so the client cannot decode it and the cover is blank. The cut bytes are cached and returned as a normal answer.",
    "### Environment",
    "- ps5upload v14.0.8, Windows desktop client and engine, PS5 firmware 14.23",
    "### Reproduction",
    "1. `/user/appmeta/CUSA01399/icon0.png` is a valid picture of 2,741,306 bytes with a complete end.",
    "2. `GET /api/ps5/app-icon?title_id=CUSA01399` returns 200 with 2,097,152 bytes, cut off before the end. The same with every size.",
    "### Root cause",
    "In `lib.rs`, `fetch_icon_blocking()` reads each candidate once, and the read succeeds with only the first part of the file.",
  ].join("\n");
  assert.deepEqual(assess({ body, labels: [] }).missing, []);
  // A few code words alone are not.
  assert.deepEqual(assess({ body: "It says `error` in 14.0.8 when I press the button in Files and nothing else happens on the PS5 or here.", labels: [] }).missing, ["evidence"]);
});

test("a wish written without a form is not a bug report", () => {
  const wish = "## Overview\nThe touchpad in v13.1.25 is a great foundation. I'd love to see it evolve into a fully customizable dashboard. This proposal has the ideas in detail.";
  assert.equal(assess({ body: wish, labels: [] }).check, false);
  // The bug form with the same words stays a bug report.
  assert.equal(assess({ body: FORM({ what: "I'd love to use it, but the copy stops at 40% each time and the app says the PS5 went away." }), labels: [] }).check, true);
});
