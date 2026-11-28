// Does a bug report carry enough to investigate? Used by .github/workflows/issue-triage.yml.
//
// Enough means all three:
//   - a description (more than a title's worth of words),
//   - the PS5Upload version,
//   - evidence: the Bug Report zip, or a screenshot / photo / video, or pasted log lines.
//
// The text is the issue body plus the author's own comments. It comes from a stranger: this
// file only reads it with bounded patterns and never runs or prints any of it.

/** Labels that mark an issue as something other than a bug: never checked. */
export const EXEMPT_LABELS = ["enhancement", "translation", "documentation", "question"];

/** The label a closed, incomplete report carries until its author completes it. */
export const NEEDS_INFO = "needs-info";

/** Marks our own comments, so one issue gets each of them once. */
export const ASK_MARK = "<!-- ps5upload-triage:ask -->";
export const THANKS_MARK = "<!-- ps5upload-triage:thanks -->";

const MAX_TEXT = 200_000;

/** Headings of the feature and translation forms: an issue made from them is not a bug. */
const NOT_A_BUG_HEADINGS = [/^### What would you like to do\?/m, /^### What it says now/m];

function stripComments(s) {
  return s.replace(/<!--[\s\S]*?-->/g, "");
}

/** The text under a form heading, up to the next heading. */
function section(body, label) {
  const at = body.indexOf(`### ${label}`);
  if (at < 0) return "";
  const rest = body.slice(at + label.length + 4);
  const end = rest.search(/^### /m);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

function hasZip(s) {
  return /github\.com\/user-attachments\/files\/\d+\/[^\s)]+/i.test(s) || /\/files\/\d+\/[^\s)]+\.zip/i.test(s);
}

function hasPicture(s) {
  return (
    /github\.com\/user-attachments\/assets\//i.test(s) ||
    /user-images\.githubusercontent\.com\//i.test(s) ||
    /<img\s[^>]*src=/i.test(s) ||
    /!\[[^\]]*\]\(https?:\/\/[^)\s]+\)/.test(s) ||
    /https?:\/\/\S+\.(png|jpe?g|webp|gif|mp4|mov)\b/i.test(s)
  );
}

/** Pasted log lines: a fenced block with a few lines in it, or several lines that look like a log. */
function hasLogs(s) {
  for (const m of s.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    const lines = m[1].split("\n").filter((l) => l.trim().length > 0);
    if (lines.length >= 3) return true;
  }
  const logish = s
    .split("\n")
    .filter((l) => /\b\d{1,2}:\d{2}:\d{2}\b/.test(l) || /\b(error|warn|failed|0x[0-9a-f]{6,8})\b/i.test(l));
  return logish.length >= 4;
}

function hasVersion(body) {
  const field = section(body, "PS5Upload version");
  if (field && field !== "_No response_") return /\d+\.\d+/.test(field);
  return /\b\d{1,2}\.\d{1,2}\.\d{1,3}\b/.test(body);
}

function describes(body) {
  const words = stripComments(body)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^### .*$/gm, " ")
    .replace(/_No response_/g, " ")
    .trim();
  // CJK text has no spaces: count characters there, words elsewhere.
  const cjk = (words.match(/[぀-ヿ㐀-鿿가-힯]/g) ?? []).length;
  const latin = words.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  return cjk >= 15 || latin >= 12;
}

/**
 * @param {{ body: string | null, labels: string[], authorComments?: string[] }} issue
 * @returns {{ check: boolean, enough: boolean, missing: ("description" | "version" | "evidence")[] }}
 */
export function assess(issue) {
  const body = stripComments(String(issue.body ?? "")).slice(0, MAX_TEXT);
  const labels = issue.labels.map((l) => l.toLowerCase());
  if (labels.some((l) => EXEMPT_LABELS.includes(l)) || NOT_A_BUG_HEADINGS.some((h) => h.test(body))) {
    return { check: false, enough: true, missing: [] };
  }
  const all = [body, ...(issue.authorComments ?? []).map((c) => stripComments(String(c ?? "")))]
    .join("\n\n")
    .slice(0, MAX_TEXT);
  const missing = [];
  if (!describes(all)) missing.push("description");
  if (!hasVersion(all)) missing.push("version");
  if (!(hasZip(all) || hasPicture(all) || hasLogs(all))) missing.push("evidence");
  return { check: true, enough: missing.length === 0, missing };
}

const ASK_LINES = {
  description:
    "- **What happened**: what you were doing, what you expected, and what you saw instead (the exact error text or code).",
  version: "- **PS5Upload version**: Help › About in the app (for example 13.0.4).",
  evidence:
    "- **The bug report zip, a screenshot, or log lines**: see below for how to get them.",
};

/** The comment posted when a report is closed for missing information. */
export function askComment(missing) {
  return [
    ASK_MARK,
    "Thanks for the report. We can't investigate it yet, because it is missing:",
    "",
    ...missing.map((m) => ASK_LINES[m]),
    "",
    "**How to get the bug report zip** (best, it has the logs and your setup, and no keys or passwords):",
    "",
    "1. Open PS5Upload on the computer or phone where the problem happened, right after it happened.",
    "2. Open **Bug Report** (in the sidebar; on a phone, in the menu) and save the zip.",
    "3. Drag the zip into a comment here, or edit the issue and drop it there.",
    "",
    "**If you can't make the zip** (the app won't open, or the problem is on the PS5's own screen): attach a screenshot or a phone photo of the screen that shows the error, and paste the lines around the error from **Activity & Logs** if you can reach it. Screenshot keys: Windows `Win+Shift+S`, macOS `Shift+Cmd+4`.",
    "",
    "This issue is closed for now. **Add what's missing in a comment or by editing the issue, and it reopens by itself.** Please don't attach game files or links to them.",
    "",
    "缺少排查问题所需的信息，暂时关闭。请在应用的 **Bug Report** 页面保存 zip 并拖到这里（或附上错误截图），并写明 PS5Upload 版本，补充后会自动重新打开。",
  ].join("\n");
}

/** The comment posted when the author completed the report and it reopened. */
export function thanksComment() {
  return `${THANKS_MARK}\nThanks, that's what we needed. Reopened.`;
}
