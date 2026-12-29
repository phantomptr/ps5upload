import { expect, it } from "vitest";

import type { UpdateCheck } from "../api/ps5";
import { useApkUpdateStore } from "./apkUpdate";
import { installTaskBridges } from "./taskBridges";
import { useTaskStore } from "./tasks";
import { useUpdateStore } from "./update";

const row = () => Object.values(useTaskStore.getState().tasks).find((t) => t.kind === "app-update");

it("an APK's download shows how far it is in the task list, as a computer's update does", () => {
  installTaskBridges();
  const result = { latest_version: "2.0.0" } as UpdateCheck;
  useUpdateStore.setState({ phase: { kind: "downloading", result } });
  useApkUpdateStore.setState({ step: { kind: "downloading", received: 0, total: 0 } });
  expect(row()).toMatchObject({ status: "running" });
  useApkUpdateStore.setState({ step: { kind: "downloading", received: 30, total: 100, source: "sourceforge" } });
  expect(row()?.progress).toMatchObject({ current: 30, total: 100, unit: "bytes" });
});
