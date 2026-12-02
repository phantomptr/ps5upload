// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readdirSync, readFileSync } from "node:fs";
// @ts-expect-error -- as above.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { PLATFORMS } from "../screens/BugReport/draft";
import { githubIssueUrl, ISSUE_TEMPLATE, type Doing, type ReportForm } from "./reportOutputs";

// #1053: the Bug Report's "Post to GitHub" link pre-fills the issue form by field id, and GitHub
// fills a dropdown only with one of its options word for word. The link sent the app's own
// platform names and had no field for "When did it start?", so dropdowns stayed empty and answers
// landed in the steps box. Every key the app sends must be a field of the form it opens, and every
// dropdown value one of that field's options.

const dir: string = fileURLToPath(new URL("../../../.github/ISSUE_TEMPLATE/", import.meta.url));

interface Field {
  type: string;
  options: string[];
}

/** The fields of an issue form, by id. Reads only the shape our templates use. */
function formFields(file: string): Map<string, Field> {
  const fields = new Map<string, Field>();
  let cur: Field | null = null;
  let inOptions = false;
  for (const line of readFileSync(dir + file, "utf8").split("\n")) {
    const type = line.match(/^ {2}- type: (\S+)/);
    if (type) {
      cur = { type: type[1], options: [] };
      inOptions = false;
      continue;
    }
    if (!cur) continue;
    const id = line.match(/^ {4}id: (\S+)/);
    if (id) fields.set(id[1], cur);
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

describe("the GitHub link matches the issue form (#1053)", () => {
  it("opens a form that exists", () => {
    expect(readdirSync(dir)).toContain(ISSUE_TEMPLATE);
  });

  it("sends only field ids of that form, and only real options for its dropdowns", () => {
    for (const link of everyLink()) {
      const p = new URL(link).searchParams;
      const template = p.get("template") ?? "";
      const fields = formFields(template);
      for (const [key, value] of p) {
        if (key === "template" || key === "title") continue;
        const field = fields.get(key);
        expect(field, `${template} has no field "${key}"`).toBeDefined();
        if (field?.type === "dropdown") expect(field.options, `${template} ${key}`).toContain(value);
        expect(field?.type, `${key} isn't a field a link can fill`).not.toBe("checkboxes");
      }
    }
  });

  it("offers in the app only platforms the form has", () => {
    expect(formFields(ISSUE_TEMPLATE).get("platform")?.options).toEqual([...PLATFORMS]);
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

  it("finds the templates' dropdowns (the reader isn't silently empty)", () => {
    const f = formFields(ISSUE_TEMPLATE);
    expect(f.get("frequency")?.options).toEqual(["Every time", "Sometimes", "Once"]);
    expect(f.get("model")?.options).toContain('PS5 (original / "phat")');
    // The other forms read the same way, for when the app opens them too.
    for (const file of ["install_upload.yml", "remote_play.yml"]) {
      expect(formFields(file).get("platform")?.type ?? formFields(file).get("mode")?.type).toBe("dropdown");
    }
  });
});
