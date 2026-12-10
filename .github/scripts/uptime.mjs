// Uptime checks for .github/workflows/uptime.yml: the Play Rooms hub (under both its names), the
// website, and the updater manifest (latest.json) on the latest release.
//
// A target is "down" after FAIL_THRESHOLD failed checks in a row (one every 30 minutes), so a
// single blip never opens an issue. Down: one open issue titled "Down: <target>" with the
// `uptime` label (GitHub notifies the owner). Up again: a comment and the issue is closed. The
// open issue is the down state, so there is never more than one per target. The count of
// failures so far is a small JSON file the workflow keeps in the Actions cache; if the cache is
// lost the count starts again at 0, which only delays an alert by one check.
//
//   node .github/scripts/uptime.mjs <state.json>     (GITHUB_TOKEN, GITHUB_REPOSITORY)
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FAIL_THRESHOLD = 2;
export const LABEL = "uptime";

/**
 * The targets. latest.json is checked through the releases API (is it on the latest release,
 * uploaded and not empty) and not downloaded: a download would count as an app's update check
 * in the stats.
 */
export const TARGETS = [
  { id: "hub", name: "hub.phantomptr.com", url: "https://hub.phantomptr.com/health", expect: (s, body) => s === 200 && body.trim() === "ok" },
  {
    id: "site",
    name: "ps5upload.phantomptr.com",
    url: "https://ps5upload.phantomptr.com/",
    expect: (s, body) => s === 200 && body.includes("PS5Upload"),
  },
  {
    id: "latest-json",
    name: "latest.json on the latest release",
    url: "https://api.github.com/repos/{repo}/releases/latest",
    api: true,
    expect: (s, body) => {
      if (s !== 200) return false;
      try {
        const a = (JSON.parse(body).assets ?? []).find((x) => x.name === "latest.json");
        return !!a && a.state === "uploaded" && a.size > 0;
      } catch {
        return false;
      }
    },
  },
  // The same hub under its second name (its own certificate on the Fly app): the default later.
  {
    id: "ps5hub",
    name: "ps5hub.phantomptr.com",
    url: "https://ps5hub.phantomptr.com/health",
    expect: (s, body) => s === 200 && body.trim() === "ok",
  },
];

export const titleOf = (target) => `Down: ${target.name}`;

/**
 * What to do. `fails` is { id: failed checks in a row so far }, `results` is { id: { ok, detail } },
 * `open` is { id: issue number } of the open "Down:" issues. Returns the new counts and the
 * actions: open an issue (once the threshold is reached and none is open) or close one (the
 * target is up again).
 */
export function decide(fails, results, open, threshold = FAIL_THRESHOLD) {
  const next = {};
  const actions = [];
  for (const t of TARGETS) {
    const r = results[t.id];
    if (!r) {
      next[t.id] = fails[t.id] ?? 0;
      continue;
    }
    if (r.ok) {
      next[t.id] = 0;
      if (open[t.id]) actions.push({ type: "close", target: t, issue: open[t.id] });
      continue;
    }
    next[t.id] = (fails[t.id] ?? 0) + 1;
    if (next[t.id] >= threshold && !open[t.id]) actions.push({ type: "open", target: t, detail: r.detail, fails: next[t.id] });
  }
  return { fails: next, actions };
}

/** The open "Down:" issues by target id, from the issues API (only exact titles count). */
export function openByTarget(issues) {
  const out = {};
  for (const t of TARGETS) {
    const hit = issues.find((i) => !i.pull_request && i.state === "open" && i.title === titleOf(t));
    if (hit) out[t.id] = hit.number;
  }
  return out;
}

async function check(t, repo, token) {
  const url = t.url.replace("{repo}", repo);
  const headers = { "User-Agent": "ps5upload-uptime" };
  if (t.api) {
    headers.Accept = "application/vnd.github+json";
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000), redirect: "follow" });
    const body = (await res.text()).slice(0, 2_000_000);
    const ok = t.expect(res.status, body);
    return { ok, detail: ok ? `HTTP ${res.status}` : `HTTP ${res.status}, not the expected answer` };
  } catch (e) {
    return { ok: false, detail: e.name === "TimeoutError" ? "no answer in 20 s" : `request failed (${e.message})` };
  }
}

async function main() {
  const stateFile = process.argv[2];
  if (!stateFile) throw new Error("usage: uptime.mjs <state.json>");
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are needed");
  const api = async (method, p, body) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${p}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "ps5upload-uptime",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok && !(method === "POST" && p === "/labels" && res.status === 422)) {
      throw new Error(`${method} ${p}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    return res.status === 204 ? null : res.json();
  };

  // Read once; no file yet (the first run) is no failures so far.
  let prev = {};
  try {
    prev = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const results = {};
  for (const t of TARGETS) results[t.id] = await check(t, repo, token);
  const issues = await api("GET", `/issues?state=open&labels=${LABEL}&per_page=100`);
  const { fails, actions } = decide(prev.fails ?? {}, results, openByTarget(issues));
  const now = new Date().toISOString();

  for (const a of actions) {
    if (a.type === "open") {
      await api("POST", "/labels", { name: LABEL, color: "b60205", description: "Opened and closed by the uptime workflow" });
      await api("POST", "/issues", {
        title: titleOf(a.target),
        labels: [LABEL],
        body: [
          `The uptime check of **${a.target.name}** failed ${a.fails} times in a row (checks run every 30 minutes).`,
          "",
          `- Checked: \`${a.target.url.replace("{repo}", repo)}\``,
          `- Last result: ${a.detail}`,
          `- Since about: ${now}`,
          "",
          "This issue closes itself when the check passes again (.github/workflows/uptime.yml).",
        ].join("\n"),
      });
      console.log(`opened: ${titleOf(a.target)}`);
    } else {
      await api("POST", `/issues/${a.issue}/comments`, { body: `Back up: the check passed at ${now}.` });
      await api("PATCH", `/issues/${a.issue}`, { state: "closed", state_reason: "completed" });
      console.log(`closed #${a.issue}: ${titleOf(a.target)}`);
    }
  }
  for (const t of TARGETS) console.log(`${t.id}: ${results[t.id].ok ? "up" : "DOWN"} (${results[t.id].detail}), failures in a row ${fails[t.id]}`);
  writeFileSync(stateFile, `${JSON.stringify({ fails, at: now })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
