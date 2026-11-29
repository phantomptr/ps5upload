import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENGINE_HEARD_WINDOW_MS,
  ENGINE_SHELL_ANSWER_HOLD_MS,
  engineAnsweredWithin,
  engineConfirmedDown,
  engineProbeVerdict,
  forgetEngineAnswers,
  heardFromEngine,
  isEngineUnreachable,
  noteEngineAnswered,
  shellAnswerExpired,
} from "./engineUnreachable";

describe("engineProbeVerdict", () => {
  it("does not call a running engine down on one slow probe", () => {
    expect(engineProbeVerdict("up", false, 1)).toBeNull();
    expect(engineProbeVerdict("up", false, 2)).toBe("down");
  });

  it("answers at once otherwise", () => {
    expect(engineProbeVerdict("up", true, 0)).toBe("up");
    expect(engineProbeVerdict("down", true, 0)).toBe("up");
    expect(engineProbeVerdict("down", false, 1)).toBe("down");
    expect(engineProbeVerdict("unknown", false, 1)).toBe("down");
  });
});

describe("isEngineUnreachable", () => {
  it("knows the desktop proxy's wording", () => {
    expect(isEngineUnreachable("error sending request for url (http://127.0.0.1:19113/api/x)")).toBe(true);
    expect(isEngineUnreachable("connection refused")).toBe(false);
  });
});

describe("an engine that answered lately is not down (#1002)", () => {
  beforeEach(() => forgetEngineAnswers());

  it("remembers an answer for a few seconds, and no longer", () => {
    expect(engineAnsweredWithin(ENGINE_HEARD_WINDOW_MS, 1_000_000)).toBe(false);
    noteEngineAnswered(1_000_000);
    expect(engineAnsweredWithin(ENGINE_HEARD_WINDOW_MS, 1_000_000 + ENGINE_HEARD_WINDOW_MS)).toBe(true);
    expect(engineAnsweredWithin(ENGINE_HEARD_WINDOW_MS, 1_000_001 + ENGINE_HEARD_WINDOW_MS)).toBe(false);
  });

  it("forgets its answers when the shell saw it exit", () => {
    noteEngineAnswered();
    forgetEngineAnswers();
    expect(engineAnsweredWithin()).toBe(false);
  });

  it("counts any answer of the engine's own, but not a 5xx a proxy could have made", () => {
    expect(heardFromEngine({ status: 404 }).status).toBe(404);
    expect(engineAnsweredWithin()).toBe(true);
    forgetEngineAnswers();
    heardFromEngine({ status: 502 });
    expect(engineAnsweredWithin()).toBe(false);
    heardFromEngine({ status: 200 });
    expect(engineAnsweredWithin()).toBe(true);
  });
});

describe("engineConfirmedDown", () => {
  it("does not call the engine down while something else just heard from it", async () => {
    const shellProbe = vi.fn(async () => false);
    expect(await engineConfirmedDown({ heardLately: true, shellProbe })).toBe(false);
    expect(shellProbe).not.toHaveBeenCalled();
  });

  it("asks the shell, which does not share the window's connections, before saying down", async () => {
    // The #1002 case: the window's probe missed twice, the engine answers the shell at once.
    expect(await engineConfirmedDown({ heardLately: false, shellProbe: async () => true })).toBe(false);
    expect(await engineConfirmedDown({ heardLately: false, shellProbe: async () => false })).toBe(true);
  });

  it("is down when the shell cannot be asked, and in the web UI when nothing answered", async () => {
    const broken = async () => {
      throw new Error("no such command");
    };
    expect(await engineConfirmedDown({ heardLately: false, shellProbe: broken })).toBe(true);
    expect(await engineConfirmedDown({ heardLately: false, shellProbe: null })).toBe(true);
    expect(await engineConfirmedDown({ heardLately: true, shellProbe: null })).toBe(false);
  });

  it("stops taking the shell's word after a minute of the window not getting through", () => {
    expect(shellAnswerExpired(0, 5_000_000)).toBe(false);
    expect(shellAnswerExpired(5_000_000, 5_000_000 + ENGINE_SHELL_ANSWER_HOLD_MS)).toBe(false);
    expect(shellAnswerExpired(5_000_000, 5_000_001 + ENGINE_SHELL_ANSWER_HOLD_MS)).toBe(true);
  });
});
