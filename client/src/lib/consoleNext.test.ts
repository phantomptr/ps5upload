import { describe, expect, it } from "vitest";

import { consoleNext, consoleStateOf, type ConsoleNextInput } from "./consoleNext";
import type { Translator } from "../state/lang";

const tr = ((_k: string, vars: Record<string, string> | undefined, fallback: string) =>
  fallback.replace(/\{(\w+)\}/g, (_, n) => String(vars?.[n] ?? ""))) as unknown as Translator;
const at = (patch: Partial<ConsoleNextInput>): ConsoleNextInput => ({
  host: "192.168.1.100",
  engineStatus: "up",
  payloadStatus: "down",
  ...patch,
});

describe("what a console needs next", () => {
  it("reads each state once, in the order that matters", () => {
    expect(consoleStateOf(at({ host: " " }))).toBe("none");
    expect(consoleStateOf(at({ engineStatus: "down", payloadStatus: "up" }))).toBe("engine");
    expect(consoleStateOf(at({ payloadStatus: "unknown" }))).toBe("checking");
    expect(consoleStateOf(at({ payloadStatus: "up", session: "needs_pairing" }))).toBe("pairing");
    expect(consoleStateOf(at({ payloadStatus: "up", session: "connected" }))).toBe("ready");
    expect(consoleStateOf(at({ power: "awake", helperTooOld: true }))).toBe("too-old");
    // Asleep comes before "you stopped it": sending is no use until it wakes.
    expect(consoleStateOf(at({ power: "rest", stopped: true }))).toBe("rest");
    expect(consoleStateOf(at({ power: "awake", stopped: true }))).toBe("stopped");
    expect(consoleStateOf(at({ power: "unreachable" }))).toBe("away");
    expect(consoleStateOf(at({ power: "awake" }))).toBe("no-helper");
    expect(consoleStateOf(at({ power: "unknown" }))).toBe("no-helper");
  });

  it("says which step is missing when the check knows", () => {
    const on = { power: "awake" as const };
    expect(consoleStateOf(at({ ...on, loader: "up" }))).toBe("no-helper");
    expect(consoleStateOf(at({ ...on, loader: "down" }))).toBe("no-loader");
    expect(consoleStateOf(at({ ...on, loader: "console_starting" }))).toBe("console-starting");
    expect(consoleStateOf(at({ loader: "helper_starting" }))).toBe("helper-starting");
    expect(consoleNext(at({ ...on, loader: "down" }), tr).next).toContain("Start the standard elfldr on the PS5");
    // #1386: on, but waiting for someone after a power cut: nothing to send, no loader to start.
    const waits = consoleNext(at({ ...on, loader: "power_loss_screen" }), tr);
    expect(waits.state).toBe("power-loss");
    expect(waits.next).toContain("not turned off properly");
    expect(waits.action).toBeNull();
    // A helper on its way needs no press; asleep and stopped still come first.
    expect(consoleNext(at({ loader: "helper_starting" }), tr).action).toBeNull();
    expect(consoleStateOf(at({ power: "rest", loader: "down" }))).toBe("rest");
    expect(consoleStateOf(at({ ...on, stopped: true, loader: "up" }))).toBe("stopped");
  });

  it("names one thing to press for each", () => {
    const action = (patch: Partial<ConsoleNextInput>) => consoleNext(at(patch), tr).action;
    expect(action({ host: "" })).toBe("add");
    expect(action({ power: "rest", canWake: true })).toBe("wake");
    expect(action({ power: "rest" })).toBeNull();
    expect(action({ power: "unreachable", canWake: true })).toBe("wake");
    expect(action({ power: "unreachable" })).toBe("find");
    expect(consoleNext(at({ power: "unreachable" }), tr).next).toContain("its address changed");
    expect(action({ power: "awake" })).toBe("send");
    expect(action({ power: "awake", stopped: true })).toBe("send");
    expect(action({ payloadStatus: "up", session: "needs_pairing" })).toBe("pair");
    expect(action({ payloadStatus: "up", session: "connected" })).toBeNull();
    expect(action({ payloadStatus: "unknown" })).toBeNull();
  });

  it("only a PS5 that was never added is told to get started", () => {
    for (const patch of [
      { power: "rest" as const },
      { power: "unreachable" as const },
      { power: "awake" as const },
      { payloadStatus: "unknown" as const },
    ])
      expect(consoleNext(at(patch), tr).title).not.toContain("get started");
    expect(consoleNext(at({ host: "" }), tr).title).toBe("Connect a PS5 to get started");
  });
});
