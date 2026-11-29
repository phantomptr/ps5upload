import { beforeEach, describe, expect, it } from "vitest";

import {
  JUST_BACK_MS,
  RP_REFUSALS_KEPT,
  noteConsolePower,
  noteRefusal,
  refusalCode,
  refusalContext,
  resetRpRefusals,
  rpRefusals,
} from "./rpRefusals";

// #1016: the PS5 crashed, the jailbreak was run again, the helper was not back yet, and the
// stream was refused with 80108b26.
const A = { id: "id-a", name: "Living room", host: "192.168.1.5" };
const B = { id: "id-b", name: "Bedroom", host: "192.168.1.6" };
const T0 = 1_000_000_000;

beforeEach(() => resetRpRefusals());

describe("what a refused start says first", () => {
  it("the helper not running on the console Play is set to", () => {
    const ctx = refusalContext(A.host, [A], { [A.host]: { payloadStatus: "down", power: "unknown" } }, T0);
    expect(ctx).toEqual({ helperDown: true, justBack: false, answering: null });
  });

  it("not the helper while the console is in rest mode, nor while its state is not known", () => {
    expect(refusalContext(A.host, [A], { [A.host]: { payloadStatus: "down", power: "rest" } }, T0).helperDown).toBe(false);
    expect(refusalContext(A.host, [A], { [A.host]: { payloadStatus: "unknown" } }, T0).helperDown).toBe(false);
    expect(refusalContext(A.host, [A], {}, T0).helperDown).toBe(false);
  });

  it("a console that did not answer a few minutes ago and answers now", () => {
    noteConsolePower({ [A.host]: { payloadStatus: "down", power: "unreachable" } }, T0);
    const now = { [A.host]: { payloadStatus: "down" as const, power: "awake" as const } };
    expect(refusalContext(A.host, [A], now, T0 + 60_000).justBack).toBe(true);
    expect(refusalContext(A.host, [A], now, T0 + JUST_BACK_MS + 1000).justBack).toBe(false);
    // Still not answering: not "just back".
    expect(
      refusalContext(A.host, [A], { [A.host]: { payloadStatus: "down", power: "unreachable" } }, T0 + 1000).justBack,
    ).toBe(false);
  });

  it("another saved console is the one answering: offered as the switch", () => {
    const rts = {
      [A.host]: { payloadStatus: "down" as const, power: "unreachable" as const },
      [B.host]: { payloadStatus: "up" as const, power: "awake" as const },
    };
    expect(refusalContext(A.host, [A, B], rts, T0).answering).toEqual(B);
    // The console Play is set to answers: no switch.
    const bothUp = { ...rts, [A.host]: { payloadStatus: "up" as const, power: "awake" as const } };
    expect(refusalContext(A.host, [A, B], bothUp, T0).answering).toBeNull();
    // One console saved: nothing to switch to.
    expect(refusalContext(A.host, [A], rts, T0).answering).toBeNull();
  });

  it("nothing when all is as it should be", () => {
    const ctx = refusalContext(A.host, [A, B], { [A.host]: { payloadStatus: "up", power: "awake" } }, T0);
    expect(ctx).toEqual({ helperDown: false, justBack: false, answering: null });
  });
});

describe("a refusal kept for a bug report", () => {
  it("has the code, the helper, the seconds since the console last did not answer, and its id", () => {
    noteConsolePower({ [A.host]: { payloadStatus: "down", power: "unreachable" } }, T0);
    const r = noteRefusal(
      "session init refused (HTTP 403): 80108b26",
      `${A.host}:9295`,
      [A, B],
      { [A.host]: { payloadStatus: "down", power: "awake" } },
      T0 + 42_000,
    );
    expect(r).toEqual({ at: T0 + 42_000, code: "80108b26", helper: "down", since_unreachable_s: 42, console_id: "id-a" });
    // Never the address.
    expect(JSON.stringify(rpRefusals())).not.toContain("192.168");
  });

  it("says when it does not know", () => {
    const r = noteRefusal("refused", "10.0.0.9", [A], {}, T0);
    expect(r).toMatchObject({ code: null, helper: "unknown", since_unreachable_s: null, console_id: null });
  });

  it("keeps the last few", () => {
    for (let i = 0; i < RP_REFUSALS_KEPT + 3; i++) noteRefusal("x", A.host, [A], {}, T0 + i);
    expect(rpRefusals()).toHaveLength(RP_REFUSALS_KEPT);
    expect(rpRefusals()[0].at).toBe(T0 + 3);
  });

  it("reads the PS5's code out of the engine's words", () => {
    expect(refusalCode("session init refused (HTTP 403): 80108B26")).toBe("80108b26");
    expect(refusalCode("session init refused (HTTP 403)")).toBeNull();
  });
});
