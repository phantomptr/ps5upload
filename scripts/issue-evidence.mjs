// Does a bug report carry enough to investigate? Used by .github/workflows/issue-triage.yml.
//
// Enough means all three:
//   - a description (more than a title's worth of words),
//   - the PS5Upload version,
//   - evidence: the Bug Report zip, or a screenshot / photo / video, or pasted log lines, or a
//     report exact enough to work from (what was called, with which files or values).
//
// An attached file (the zip, or a saved log) also answers the version: the app writes it there.
//
// The text is the issue body plus the author's own comments. It comes from a stranger: this
// file only reads it with bounded patterns and never runs or prints any of it.

/** Labels that mark an issue as something other than a bug: never checked. */
export const EXEMPT_LABELS = ["enhancement", "translation", "documentation", "question"];

/** An issue written without the bug form that asks for something new. */
const ASKS_FOR_NEW = /\b(feature request|this proposal|i(?:'|\u2019)?d love|i would love|please add|it would be (?:nice|great))\b/i;
const BUG_FORM = /^### (?:What happened|What goes wrong|What were you doing)/m;

/** The label a closed, incomplete report carries until its author completes it. */
export const NEEDS_INFO = "needs-info";

/** Marks our own comments, so one issue gets each of them once. */
export const ASK_MARK = "<!-- ps5upload-triage:ask -->";
export const THANKS_MARK = "<!-- ps5upload-triage:thanks -->";

const MAX_TEXT = 200_000;
const MAX_COMMENTS = 50;

/** Headings of the feature and translation forms: an issue made from them is not a bug. */
const NOT_A_BUG_HEADINGS = [/^### What would you like to do\?/m, /^### What it says now/m];

/**
 * `s` without every `open … close` span (the shortest ones), each replaced by `keep`. One pass:
 * a pattern like /<!--[\s\S]*?-->/ rescans the rest of the text from every unclosed opener, which
 * on a body made of openers takes minutes and would stall the workflow.
 */
function cut(s, open, close, keep = "") {
  let out = "";
  let i = 0;
  for (;;) {
    const a = s.indexOf(open, i);
    if (a < 0) break;
    const b = s.indexOf(close, a + open.length);
    if (b < 0) break;
    out += s.slice(i, a) + keep;
    i = b + close.length;
  }
  return out + s.slice(i);
}

function stripComments(s) {
  return cut(s, "<!--", "-->");
}

/** One piece of text from the issue: a string, bounded, without hidden comments. */
function clean(s) {
  return stripComments(String(s ?? "").slice(0, MAX_TEXT));
}

/** The text under a form heading, up to the next heading. */
function section(body, label) {
  const m = new RegExp(`^### ${label}[ \\t]*$`, "m").exec(body);
  if (!m) return "";
  const rest = body.slice(m.index + m[0].length);
  const end = rest.search(/^### /m);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

function hasZip(s) {
  return /github\.com\/user-attachments\/files\/\d+\/[^\s)]+/i.test(s) || /github\.com\/[^\s/]+\/[^\s/]+\/files\/\d+\/[^\s)]+/i.test(s);
}

// Every repeat below has a limit, so no input makes a pattern rescan the whole text per opener.
function hasPicture(s) {
  return (
    /github\.com\/user-attachments\/assets\//i.test(s) ||
    /github\.com\/[^\s/]{1,100}\/[^\s/]{1,100}\/assets\/\d+\//i.test(s) ||
    /user-images\.githubusercontent\.com\//i.test(s) ||
    /<img\s[^>]{0,2000}?src=/i.test(s) ||
    /!\[[^\]\n]{0,300}\]\(https?:\/\/[^)\s]{1,2000}\)/.test(s) ||
    /https?:\/\/\S{1,2000}?\.(png|jpe?g|webp|gif|mp4|mov)\b/i.test(s)
  );
}

const LOG_WORDS = /\b(error|warn|warning|failed|panic|panicked|refused|timed out|timeout|errno|0x[0-9a-f]{6,8})\b/i;

/** Pasted log lines: a fenced block with a few lines in it, or several lines that look like a log. */
function hasLogs(s) {
  // Odd pieces sit between two fences; the last piece of an even count has no closing fence.
  const parts = s.split("```");
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const nl = parts[i].indexOf("\n");
    if (nl < 0) continue;
    const lines = parts[i].slice(nl + 1).split("\n").filter((l) => l.trim().length > 0);
    if (lines.length >= 3) return true;
  }
  const logish = s.split("\n").filter((l) => /\b\d{1,2}:\d{2}:\d{2}\b/.test(l) || LOG_WORDS.test(l));
  return logish.length >= 4;
}

/** A long report that names exact things: calls, files, values as `code` (#1373 had the cause and the
 *  line in our source, and was closed for having no screenshot). */
function exact(s) {
  const code = s.split("\n").reduce((n, l) => n + Math.floor((l.slice(0, 2000).split("`").length - 1) / 2), 0);
  return code >= 6 && s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length >= 80;
}

/** A full app version anywhere in the text: 13.0.4 or v13.0.4, not part of a longer number. */
const FULL_VERSION = /(?<![\d.])v?\d{1,2}\.\d{1,2}\.\d{1,3}(?![\d])/i;

function hasVersion(text) {
  const field = section(text, "PS5Upload version");
  // The form's field first. When it is empty or holds no number ("latest"), a full version said
  // anywhere else still counts (the author's reply "I'm on v13.0.4"); a two-part number elsewhere
  // does not, because that is what a firmware looks like.
  if (field && field !== "_No response_" && /\d+\.\d+/.test(field)) return true;
  return FULL_VERSION.test(text);
}

function describes(text) {
  let words = cut(text, "```", "```", " ");
  words = cut(words, "<", ">", " ")
    .replace(/!\[[^\]\n]{0,300}\]\([^)\s]{0,2000}\)/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^### .*$/gm, " ")
    .replace(/_No response_/g, " ")
    .trim();
  // Writing with no spaces between words (Chinese, Japanese, Korean, Thai, Lao, Khmer, Burmese):
  // count characters there, words elsewhere.
  const unspaced = (words.match(/[぀-ヿ㐀-鿿가-힯฀-๿຀-໿က-႟ក-៿]/g) ?? []).length;
  const spaced = words.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  return unspaced >= 15 || spaced >= 12;
}

/**
 * @param {{ body: string | null, labels: string[], authorComments?: string[] }} issue
 * @returns {{ check: boolean, enough: boolean, missing: ("description" | "version" | "evidence")[] }}
 */
export function assess(issue) {
  const body = clean(issue.body);
  const labels = issue.labels.map((l) => l.toLowerCase());
  if (labels.some((l) => EXEMPT_LABELS.includes(l)) || NOT_A_BUG_HEADINGS.some((h) => h.test(body)) || (!BUG_FORM.test(body) && ASKS_FOR_NEW.test(body))) {
    return { check: false, enough: true, missing: [] };
  }
  // The newest comments first after the body: a long thread must not push the one that
  // completes the report past the limit.
  const comments = (issue.authorComments ?? []).slice(-MAX_COMMENTS).reverse().map(clean);
  const all = [body, ...comments].join("\n\n").slice(0, MAX_TEXT);
  const missing = [];
  if (!describes(all)) missing.push("description");
  const zip = hasZip(all);
  if (!(zip || hasVersion(all))) missing.push("version");
  if (!(zip || hasPicture(all) || hasLogs(all) || exact(all))) missing.push("evidence");
  return { check: true, enough: missing.length === 0, missing };
}

/**
 * What the workflow should do for one event. Pure: the workflow fetches, this decides.
 *
 * - `close`: a new report that is not enough.
 * - `reopen`: a report this closed, completed by its author.
 * - `nothing`: everything else, with the reason for the log.
 *
 * Reopens only what this workflow closed and has not reopened before: an issue a maintainer
 * closed (as done, or again after it reopened) stays closed whatever its author writes.
 *
 * @param {{
 *   opened: boolean,
 *   sender: string | undefined,
 *   issue: { state: string, state_reason?: string | null, user?: { login?: string } | null,
 *            author_association?: string, body?: string | null, labels: (string | { name?: string | null })[] },
 *   comments: { user?: { login?: string } | null, body?: string | null }[],
 * }} input
 * @returns {{ do: "nothing" | "close" | "reopen", why: string, missing: string[] }}
 */
export function decide({ opened, sender, issue, comments }) {
  const nothing = (why, missing = []) => ({ do: "nothing", why, missing });
  const author = issue.user?.login;
  if (!author) return nothing("the author's account is gone");
  if (["OWNER", "MEMBER", "COLLABORATOR"].includes(issue.author_association ?? "")) {
    return nothing("the author is a maintainer");
  }
  const labels = issue.labels.map((l) => (typeof l === "string" ? l : (l.name ?? "")));
  const waiting =
    issue.state === "closed" && issue.state_reason === "not_planned" && labels.includes(NEEDS_INFO);
  const fresh = opened && issue.state === "open";
  if (!fresh && !waiting) return nothing("not new and not waiting for information");
  // Only the author completes their own report.
  if (!fresh && sender !== author) return nothing("not the author");

  // Our own comments only: the author writing a marker changes nothing.
  const ours = comments.filter((c) => c.user?.login !== author).map((c) => c.body ?? "");
  const authorComments = comments.filter((c) => c.user?.login === author).map((c) => c.body ?? "");
  const verdict = assess({ body: issue.body ?? "", labels, authorComments });
  if (!verdict.check) return nothing("not a bug report");

  if (fresh) {
    if (verdict.enough) return nothing("enough to investigate");
    if (ours.some((b) => b.includes(ASK_MARK))) return nothing("already asked");
    return { do: "close", why: "missing information", missing: verdict.missing };
  }
  if (!verdict.enough) return nothing("still missing information", verdict.missing);
  if (ours.some((b) => b.includes(THANKS_MARK))) return nothing("reopened once already; closed again by hand");
  return { do: "reopen", why: "completed by the author", missing: [] };
}

/** What the first line says is missing, in a few words each. */
const HEADLINE = {
  evidence: "no bug report zip, logs or screenshots",
  version: "no PS5Upload version",
  description: "no description of what happened",
};

/** The same in Chinese, for the summary at the end. */
const HEADLINE_ZH = {
  evidence: "bug report zip、日志或截图",
  version: "PS5Upload 版本",
  description: "问题描述",
};

const ASK_LINES = {
  evidence:
    "- **The bug report zip, log lines, or a screenshot / phone photo of the error**: any one of them is enough. See below for how to get them.",
  version: "- **PS5Upload version**: Help › About in the app (for example 13.0.4). The zip has it too.",
  description:
    "- **What happened**: what you were doing, what you expected, and what you saw instead (the exact error text or code).",
};

/** "a", "a and b", "a, b and c". */
function listOf(parts) {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** The comment posted when a report is closed for missing information. Its first lines say why
 *  it closed, that it reopens by itself, and that nobody judged the bug: people read "closed" as
 *  "rejected" otherwise. */
export function askComment(missing) {
  // The evidence first: it is what most reports lack and what the headline must name.
  const order = ["evidence", "version", "description"].filter((m) => missing.includes(m));
  return [
    ASK_MARK,
    `**This issue was closed automatically because it has ${listOf(order.map((m) => HEADLINE[m]))}.**`,
    "",
    `**It reopens by itself** as soon as you add ${
      order.length > 1 ? "them" : order[0] === "evidence" ? "any one of them (the zip, pasted log lines, or a screenshot or phone photo of the error)" : "it"
    } in a comment or by editing the issue. Nobody has looked at the bug or judged it yet; we need ${order.length === 1 ? "this" : "these"} to start.`,
    "",
    "What to add:",
    "",
    ...order.map((m) => ASK_LINES[m]),
    "",
    "**How to get the bug report zip** (best: it has the logs, your setup and the version, and no keys or passwords):",
    "",
    "1. Open PS5Upload on the computer or phone where the problem happened, right after it happened.",
    "2. Open **Bug Report** (in the sidebar) and press **Create report**.",
    "   - **On a phone:** **More › Bug report**. The zip is saved to the phone's **Downloads** folder (iPhone: **Files › On My iPhone › PS5Upload**).",
    "3. Drag the zip into a comment here (on a phone, attach it from the comment box).",
    "",
    "**Can't make the zip?** Attach a screenshot or a phone photo of the error instead, and if you can, open **Activity & Logs › Logs**, press **Download**, and attach that file too. Screenshot keys: Windows `Win+Shift+S`, macOS `Shift+Cmd+4`.",
    "",
    "Please don't attach game files or links to them.",
    "",
    `此问题因缺少${order.map((m) => HEADLINE_ZH[m]).join("、")}而被自动关闭，并不是否定这个问题。请在应用的 **Bug Report** 页面（手机：More › Bug report）创建 zip 并拖到评论中，或附上错误截图/照片；补充后会自动重新打开。`,
  ].join("\n");
}

/** The comment posted when the author completed the report and it reopened. */
export function thanksComment() {
  return `${THANKS_MARK}\nThanks, that's what we needed. Reopened.`;
}
