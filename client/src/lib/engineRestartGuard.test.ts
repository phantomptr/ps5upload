import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ answering: false, active: [] })) }));

import type { EngineRunningWork, EngineWorkItem } from "./engineDiagnosis";
import { clearToRestartEngine, restartQuestion, restartWarning, runningWorkKind } from "./engineRestartGuard";
import type { Task } from "../state/tasks";

const tr = (_key: string, vars?: Record<string, string | number>, fallback?: string) =>
  (fallback ?? "").replace(/\{(\w+)\}/g, (_m, k: string) => String(vars?.[k] ?? ""));

const item = (id: string, kind = "job"): EngineWorkItem => ({ id, kind, label: "" });
const task = (kind: string, engineJobId: string) => ({ kind, engineJobId }) as unknown as Task;
const work = (...active: EngineWorkItem[]): EngineRunningWork => ({ answering: true, active });

describe("what a restart would end", () => {
  it("names a conversion from the app's own task, which the engine only calls a job", () => {
    expect(runningWorkKind(item("7"), [task("fpkg-convert", "7")])).toBe("conversion");
    expect(runningWorkKind(item("7"), [task("fpkg-convert", "8")])).toBe("job");
    expect(restartWarning(tr, [item("7")], [task("fpkg-convert", "7")])).toBe(
      "A conversion is running. Restarting the engine ends it.",
    );
  });

  it("names uploads, downloads and installs from the task or from the engine", () => {
    expect(runningWorkKind(item("1", "upload"), [])).toBe("upload");
    expect(runningWorkKind(item("1"), [task("upload-dir", "1")])).toBe("upload");
    expect(runningWorkKind(item("1", "download"), [])).toBe("download");
    expect(runningWorkKind(item("1", "upload"), [task("download", "1")])).toBe("download");
    expect(runningWorkKind(item("1", "install"), [])).toBe("install");
    expect(runningWorkKind(item("1"), [task("pkg-install", "1")])).toBe("install");
    expect(runningWorkKind(item("1", "share"), [])).toBe("job");
    expect(restartWarning(tr, [item("1", "upload")], [])).toContain("An upload is running");
  });

  it("names a save backup the engine runs, whoever started it (#1412)", () => {
    expect(runningWorkKind(item("local-1", "save-backup"), [])).toBe("backup");
    expect(restartWarning(tr, [item("local-1", "save-backup")], [])).toContain("A save backup is running");
  });

  it("counts several, and says nothing when nothing runs", () => {
    expect(restartWarning(tr, [item("1"), item("2", "upload"), item("3")], [])).toBe(
      "3 jobs are running. Restarting the engine ends them.",
    );
    expect(restartWarning(tr, [], [])).toBeNull();
    expect(restartQuestion(tr, work(), [])).toBeNull();
  });

  it("asks as a destructive question", () => {
    const q = restartQuestion(tr, work(item("7")), [task("fpkg-convert", "7")]);
    expect(q).toMatchObject({
      title: "Restart while work is running?",
      message: "A conversion is running. Restarting the engine ends it.",
      confirmLabel: "Restart anyway",
      destructive: true,
    });
  });
});

describe("clearToRestartEngine", () => {
  it("restarts without a question when the engine runs nothing or does not answer", async () => {
    const confirm = vi.fn(async () => true);
    expect((await clearToRestartEngine(confirm, tr, async () => work())).go).toBe(true);
    const silent = await clearToRestartEngine(confirm, tr, async () => ({ answering: false, active: [] }));
    expect(silent.go).toBe(true);
    expect(silent.work.answering).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not restart over running work unless the person says so (#1002)", async () => {
    const busy = async () => work(item("7"));
    const no = vi.fn(async (_q: unknown) => false);
    const refused = await clearToRestartEngine(no, tr, busy);
    expect(refused.go).toBe(false);
    expect(refused.work.answering).toBe(true);
    expect(no).toHaveBeenCalledTimes(1);
    expect(no.mock.calls[0][0]).toMatchObject({ destructive: true, confirmLabel: "Restart anyway" });
    expect((await clearToRestartEngine(async () => true, tr, busy)).go).toBe(true);
  });
});
