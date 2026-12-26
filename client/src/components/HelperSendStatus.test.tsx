import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { HelperSendState } from "../state/helperSend";
import type { Translator } from "../state/lang";
import { HelperSendStatus, helperSendView } from "./HelperSendStatus";

const tr = ((_k: string, vars: Record<string, string> | undefined, fallback: string) =>
  fallback.replace(/\{(\w+)\}/g, (_, n) => String(vars?.[n] ?? ""))) as unknown as Translator;

const show = (send: HelperSendState | null, now?: number) =>
  renderToStaticMarkup(<HelperSendStatus host="192.168.1.100" send={helperSendView(send, tr, now)} />);

describe("what a helper send says under its button", () => {
  it("is nothing without a send, and the step while one runs", () => {
    expect(show(null)).toBe("");
    expect(show({ state: "busy", phase: "waiting", msg: "Starting the helper…", startedAtMs: 1 })).toContain("Starting the helper…");
  });

  it("a failure is an alert, with Send anyway only where a person may insist", () => {
    const plain = show({ state: "fail", phase: null, msg: "No loader is running.", startedAtMs: 1 });
    expect(plain).toContain('role="alert"');
    expect(plain).not.toContain("Send anyway");
    expect(show({ state: "fail", phase: null, msg: "An install is running.", startedAtMs: 1, forceable: true })).toContain("Send anyway");
  });

  it("a helper kept because port 9021 is closed can be updated for the next restart (#1335, #1353)", () => {
    const kept = show({ state: "fail", phase: null, msg: "Nothing was sent.", startedAtMs: 1, kept: true });
    expect(kept).toContain("Update for the next restart");
    expect(kept).not.toContain("Send anyway");
    expect(show({ state: "fail", phase: null, msg: "No loader is running.", startedAtMs: 1 })).not.toContain("next restart");
  });

  it("a send held back counts down, and is over by itself when the wait ends", () => {
    const held: HelperSendState = {
      state: "fail",
      phase: null,
      msg: "the text of the first second",
      startedAtMs: 0,
      forceable: true,
      hold: { kind: "started", until: 42_000 },
    };
    const html = show(held, 0);
    expect(html).toContain("The PS5 just started");
    expect(html).toContain("You can send it in 42 s.");
    expect(html).toContain("Send anyway");
    // Not a fault: no alert, nothing red.
    expect(html).not.toContain('role="alert"');
    expect(show(held, 12_000)).toContain("You can send it in 30 s.");
    expect(show(held, 42_000)).toBe("");
  });
});
