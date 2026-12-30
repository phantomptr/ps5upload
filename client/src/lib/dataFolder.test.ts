import { describe, expect, it } from "vitest";

import { dataFolderText, type DataFolderProblem } from "./dataFolder";

const tr = (_k: string, vars: Record<string, string | number> | undefined, fallback: string) =>
  fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(vars?.[name] ?? ""));
const base: DataFolderProblem = { dir: "/data/.ps5upload", owner: "0:0", user: "1000:1000", error: "x", restart: false };

describe("the data folder that can't be written, in words", () => {
  it("names both users and the command's place for a folder that is another user's", () => {
    const t = dataFolderText({ ...base, command: "docker run …" }, tr);
    expect(t.body).toBe("The folder /data/.ps5upload belongs to user 0:0, but PS5Upload runs as 1000:1000.");
    expect(t.todo).toContain("Run this on the server");
    expect(dataFolderText(base, tr).todo).toContain("Give this user write access");
  });

  it("says a read-only mount for what it is: no owner, no command helps", () => {
    const t = dataFolderText({ ...base, read_only: true, command: null }, tr);
    expect(t.body).toBe("The folder /data/.ps5upload is mounted read-only.");
    expect(t.todo).toContain("Mount it so that it can be written");
    expect(`${t.body} ${t.todo}`).not.toMatch(/belongs to|write access/);
  });

  it("asks only for a restart once the folder can be written", () => {
    const t = dataFolderText({ ...base, restart: true }, tr);
    expect(t.body).toBe("");
    expect(t.todo).toContain("Restart PS5Upload");
  });
});
