// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readdirSync, readFileSync } from "node:fs";
// @ts-expect-error -- as above.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { PLATFORMS } from "../screens/BugReport/draft";
import { githubIssueUrl, ISSUE_TEMPLATE, type Doing, type ReportForm } from "./reportOutputs";

// #1053: the Bug Report's "Post to GitHub" link pre-fills the issue form by field id. GitHub fills
// text fields from a link but never a dropdown, even with an option's exact words (checked by hand
// in a signed-in browser, 2026-12), so the bug form's choice fields are text fields that list their
// answers as "One of: a · b · c". Every key the app sends must be a text field of the form it
// opens, and every answer for a choice field one of the answers that field lists.

const dir: string = fileURLToPath(new URL("../../../.github/ISSUE_TEMPLATE/", import.meta.url));

interface Field {
  type: string;
  options: string[];
  /** The answers a text field lists in its description ("One of: a · b"); empty when it lists none. */
  choices: string[];
}

/** The fields of an issue form, by id. Reads only the shape our templates use. */
function formFields(file: string): Map<string, Field> {
  const fields = new Map<string, Field>();
  let cur: Field | null = null;
  let inOptions = false;
  for (const line of readFileSync(dir + file, "utf8").split("\n")) {
    const type = line.match(/^ {2}- type: (\S+)/);
    if (type) {
      cur = { type: type[1], options: [], choices: [] };
      inOptions = false;
      continue;
    }
    if (!cur) continue;
    const id = line.match(/^ {4}id: (\S+)/);
    if (id) fields.set(id[1], cur);
    const desc = line.match(/^ {6}description: (.*)$/);
    const listed = desc && unquote(desc[1].trim()).match(/^One of: (.*)$/);
    if (listed) cur.choices = listed[1].split(" · ");
    if (/^ {6}options:/.test(line)) inOptions = true;
    else if (inOptions && /^ {8}- /.test(line)) cur.options.push(unquote(line.replace(/^ {8}- /, "").trim()));
    else if (!/^ {8}/.test(line)) inOptions = false;
  }
  return fields;
}

function unquote(s: string): string {
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/.test(s)) return JSON.parse(s) as string;
  return s;
}

const base: ReportForm = {
  console: "PS5",
  doing: "connecting",
  doingOther: "",
  whatHappened: "It disconnected",
  pinned: [],
  steps: "1. open Files",
  frequency: "every_time",
  started: "always",
  appVersion: "13.0.16",
  platform: "Android",
  firmware: "12.40",
  model: "Phat",
  payloads: "kstuff",
  githubIssueUrl: "",
};

const DOINGS: Doing[] = ["connecting", "uploading", "installing", "browsing", "launching", "payloads", "other"];

/** A link for every answer each choice in the app can have. */
function everyLink(): string[] {
  const forms: Partial<ReportForm>[] = [
    ...DOINGS.map((doing) => ({ doing, doingOther: "x" })),
    ...(["once", "sometimes", "every_time", ""] as const).map((frequency) => ({ frequency })),
    ...(["after_app_update", "after_fw_update", "always", "unknown", ""] as const).map((started) => ({ started })),
    ...[...PLATFORMS, "iOS", "Browser / self-hosted web UI"].map((platform) => ({ platform })),
    ...["CFI-1015A", "CFI-1216", "CFI-2016", "CFI-7019", "Slim", "PS5 Pro", "Phat", "", "no idea"].map((model) => ({ model })),
  ];
  return forms.map((over) => githubIssueUrl({ ...base, ...over }, ["12:00 [engine] warn x"]));
}

// Long simulations and file reads: a slow CI runner needs more than the 5 s default.
describe("the GitHub link matches the issue form (#1053)", { timeout: 60_000 }, () => {
  it("opens a form that exists", () => {
    expect(readdirSync(dir)).toContain(ISSUE_TEMPLATE);
  });

  it("sends only text fields of that form, and only answers its choice fields list", () => {
    for (const link of everyLink()) {
      const p = new URL(link).searchParams;
      const template = p.get("template") ?? "";
      const fields = formFields(template);
      for (const [key, value] of p) {
        if (key === "template" || key === "title") continue;
        const field = fields.get(key);
        expect(field, `${template} has no field "${key}"`).toBeDefined();
        expect(["input", "textarea"], `${key} is a ${field?.type}: a link can't fill it`).toContain(field?.type);
        if (field?.choices.length) expect(field.choices, `${template} ${key}`).toContain(value);
      }
    }
  });

  it("fills every choice field of the form, whatever was picked in the app", () => {
    for (const key of ["area", "frequency", "started", "platform", "model"]) {
      expect(formFields(ISSUE_TEMPLATE).get(key)?.choices.length, key).toBeGreaterThan(0);
    }
    for (const doing of DOINGS) {
      expect(new URL(githubIssueUrl({ ...base, doing }, [])).searchParams.get("area"), doing).toBeTruthy();
    }
  });

  it("offers in the app only platforms the form has", () => {
    expect(formFields(ISSUE_TEMPLATE).get("platform")?.choices).toEqual([...PLATFORMS]);
  });

  it("sends a short title", () => {
    const title = new URL(githubIssueUrl({ ...base, whatHappened: "x".repeat(300) }, [])).searchParams.get("title");
    expect(title?.startsWith("[Connecting] x")).toBe(true);
    expect([...(title ?? "")].length).toBeLessThanOrEqual(100);
  });

  it("puts each answer in its own field, as in the report", () => {
    const p = new URL(githubIssueUrl(base, [])).searchParams;
    expect(p.get("repro")).toBe("1. open Files");
    expect(p.get("frequency")).toBe("Every time");
    expect(p.get("started")).toBe("Always");
    expect(p.get("platform")).toBe("Android");
    expect(p.get("model")).toBe('PS5 (original / "phat")');
    expect(p.get("firmware")).toBe("12.40");
    expect(p.get("area")).toBe("Connecting to the PS5 / the helper payload");
  });

  it("reads the form's choices (the reader isn't silently empty)", () => {
    const f = formFields(ISSUE_TEMPLATE);
    expect(f.get("frequency")?.choices).toEqual(["Every time", "Sometimes", "Once"]);
    expect(f.get("model")?.choices).toContain('PS5 (original / "phat")');
    // The other forms read the same way, for when the app opens them too.
    for (const file of ["install_upload.yml", "remote_play.yml"]) {
      expect(formFields(file).get("platform")?.type ?? formFields(file).get("mode")?.type).toBe("dropdown");
    }
  });
});
