import { describe, expect, it } from "vitest";
import {
  publicOutputs,
  DISCORD_MAX,
  GITHUB_URL_MAX,
  discordText,
  githubIssueUrl,
  reportMarkdown,
  reportTitle,
  truncateChars,
  type ReportForm,
} from "./reportOutputs";

const form = (over: Partial<ReportForm> = {}): ReportForm => ({
  console: "PS5 Pro",
  doing: "connecting",
  doingOther: "",
  whatHappened: "It disconnected and won't come back until I reboot",
  pinned: [],
  steps: "",
  frequency: "sometimes",
  started: "unknown",
  appVersion: "6.5.2",
  platform: "macOS (Apple Silicon)",
  firmware: "13.60",
  model: "CFI-7019",
  payloads: "kstuff-lite 1.11, ShadowMountPlus 1.7beta4",
  githubIssueUrl: "",
  ...over,
});

describe("githubIssueUrl", () => {
  it("prefills the issue form's fields", () => {
    const u = new URL(githubIssueUrl(form(), ["18:27 [helper] [fatal] signal 11"]));
    expect(u.origin + u.pathname).toBe("https://github.com/phantomptr/ps5upload/issues/new");
    const p = u.searchParams;
    expect(p.get("template")).toBe("bug_report.yml");
    expect(p.get("title")).toBe("[Connecting] It disconnected and won't come back until I reboot");
    expect(p.get("platform")).toBe("macOS (Apple Silicon)");
    expect(p.get("version")).toBe("6.5.2");
    expect(p.get("firmware")).toBe("13.60");
    expect(p.get("model")).toBe("PS5 Pro");
    expect(p.get("started")).toBe("Don't know");
    // No steps given: how often and since when have fields of their own, not the steps box.
    expect(p.has("repro")).toBe(false);
    expect(p.get("frequency")).toBe("Sometimes");
    expect(p.get("payloads")).toContain("kstuff-lite");
    expect(p.get("logs")).toContain("[fatal] signal 11");
  });

  it("stays under the limit, cutting logs before the description", () => {
    const u = githubIssueUrl(form({ whatHappened: "多".repeat(3000) }), Array(500).fill("x".repeat(80)));
    expect(u.length).toBeLessThanOrEqual(GITHUB_URL_MAX);
    const p = new URL(u).searchParams;
    expect(p.get("logs")).toContain("(truncated — the bug report zip has all of it)");
  });

  it("keeps a model the dropdown has no option for next to the firmware", () => {
    expect(new URL(githubIssueUrl(form({ model: "devkit" }), [])).searchParams.get("firmware")).toBe("13.60 (devkit)");
  });

  it("sends only the newest few warnings: the zip has the rest", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const logs = new URL(githubIssueUrl(form(), lines)).searchParams.get("logs") ?? "";
    expect(logs).toContain("line 29");
    expect(logs).not.toContain("line 19");
  });

  it("stays under the limit when the steps and payloads are long too", () => {
    const u = githubIssueUrl(form({ steps: "s".repeat(9000), payloads: "p".repeat(4000), whatHappened: "w".repeat(3000) }), []);
    expect(u.length).toBeLessThanOrEqual(GITHUB_URL_MAX);
  });

  it("never says a zip is attached: a link can't attach one", () => {
    const short = new URL(githubIssueUrl(form(), ["18:27 [helper] [fatal] signal 11"])).searchParams;
    const long = new URL(githubIssueUrl(form(), Array(500).fill("x".repeat(80)))).searchParams;
    for (const p of [short, long]) {
      for (const v of p.values()) expect(v).not.toMatch(/attached/i);
      // The template's zip box is left empty for the drag.
      expect(p.has("report-zip")).toBe(false);
    }
    expect(discordText(form())).not.toMatch(/attached/i);
  });

  it("keeps the description whole when cutting the logs is enough", () => {
    const u = githubIssueUrl(form(), Array(500).fill("y".repeat(80)));
    expect(new URL(u).searchParams.get("what-happened")).toContain("It disconnected");
  });
});

describe("discordText", () => {
  it("fits Discord and includes the issue link", () => {
    const t = discordText(
      form({ whatHappened: "y".repeat(5000), githubIssueUrl: "https://github.com/phantomptr/ps5upload/issues/999" }),
    );
    expect(t.length).toBeLessThanOrEqual(DISCORD_MAX);
    expect(t).toContain("issues/999");
    expect(t).toContain("6.5.2");
  });
});

describe("truncateChars", () => {
  it("never splits a surrogate pair", () => {
    const s = truncateChars("😀".repeat(10), 5, "…");
    expect([...s].every((c) => c === "😀" || c === "…")).toBe(true);
    expect([...s].length).toBeLessThanOrEqual(5);
  });
  it("leaves short text alone", () => {
    expect(truncateChars("abc", 5, "…")).toBe("abc");
  });
});

describe("reportTitle", () => {
  it("uses the Other text and caps the length", () => {
    const t = reportTitle(form({ doing: "other", doingOther: "Cheats", whatHappened: "a".repeat(300) }));
    expect(t.startsWith("[Cheats] ")).toBe(true);
    expect(t.length).toBeLessThanOrEqual(100);
  });
});

describe("reportMarkdown", () => {
  it("has every answer, untruncated", () => {
    const md = reportMarkdown(form({ whatHappened: "z".repeat(9000), steps: "1. open Hardware" }), ["line"]);
    expect(md).toContain("z".repeat(9000));
    expect(md).toContain("1. open Hardware");
    expect(md).toContain("CFI-7019");
  });
});

describe("publicOutputs", () => {
  const leaky = form({
    console: "192.0.2.100",
    whatHappened: "It lost 192.0.2.100 again at /Users/me/x",
    pinned: [{ ts: 0, src: "engine", cat: "connection", level: "warn", code: "status_failed", console: "192.0.2.100", msg: "connect 192.0.2.100:9120 refused" }],
  });

  it("redacts what goes to GitHub and Discord when redaction is on", () => {
    const o = publicOutputs(leaky, ["status_failed connect 192.0.2.99:9120"], true);
    expect(decodeURIComponent(o.githubUrl)).not.toMatch(/192\.168/);
    expect(o.discordText).not.toMatch(/192\.168/);
    expect(decodeURIComponent(o.githubUrl)).toContain("<ip-1>");
    expect(o.discordText).not.toContain("/Users/me");
  });

  it("leaves addresses when redaction is off", () => {
    expect(decodeURIComponent(publicOutputs(leaky, [], false).githubUrl)).toContain("192.0.2.100");
  });
});
