import { afterEach, describe, expect, it, vi } from "vitest";
import { streamErrorMessage } from "./StreamPanel";
import { sameUserEndMessage, streamErrorFor } from "./streamErrors";

describe("streamErrorFor", () => {
  const lost = { code: "lost", detail: "" } as const;

  it("shows a stream's error on the page of the console it streamed", () => {
    expect(streamErrorFor(lost, "192.0.2.10", "192.0.2.10")).toBe(lost);
  });

  it("keeps it off another console's page", () => {
    expect(streamErrorFor(lost, "192.0.2.10", "192.0.2.11")).toBeNull();
  });

  it("shows it when the console is not known on either side", () => {
    expect(streamErrorFor(lost, null, "192.0.2.11")).toBe(lost);
    expect(streamErrorFor(lost, "192.0.2.10", null)).toBe(lost);
    expect(streamErrorFor(null, "192.0.2.10", "192.0.2.10")).toBeNull();
  });
});

// The English fallback, as the app shows it without a translation.
const tr = ((_key: string, _vars: unknown, fallback?: string) => fallback ?? "") as Parameters<
  typeof streamErrorMessage
>[0];

describe("streamErrorMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("names Windows' firewall only in the Windows app, when the PS5 doesn't answer", () => {
    const at = (ua: string, app: boolean) => {
      vi.stubGlobal("navigator", { userAgent: ua });
      vi.stubGlobal("window", app ? { __TAURI_INTERNALS__: {} } : {});
      return streamErrorMessage(tr, { code: "unreachable", detail: "" });
    };
    const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
    expect(at(windows, true)).toContain("choose Allow");
    expect(at(windows, false)).not.toContain("Windows");
    expect(at("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", true)).not.toContain("Windows");
  });

  it("says a stream lost mid-way dropped, not just that it stopped", () => {
    const m = streamErrorMessage(tr, { code: "lost", detail: "" });
    expect(m).toContain("dropped during the stream");
    expect(m).not.toBe(streamErrorMessage(tr, { code: "other", detail: "" }));
  });

  it("tells how to turn Remote Play on when the console has it switched off", () => {
    const m = streamErrorMessage(tr, { code: "rp_off", detail: "" });
    expect(m).toContain("Settings › System › Remote Play");
  });

  it("says what to check when the PS5 refuses with a code we don't know", () => {
    const m = streamErrorMessage(tr, { code: "refused", detail: "session init refused (HTTP 403): 80108b26" });
    expect(m).toContain("refused to start Remote Play");
    expect(m).toContain("Restart the PS5");
  });

  it("says the PS5 forgot the pairing and to pair again, not just that it refused (#1009)", () => {
    const m = streamErrorMessage(tr, { code: "pairing_unknown", detail: "session init refused (HTTP 403): 80108b26" });
    expect(m).toContain("doesn't recognise this pairing");
    expect(m).toContain("after a reset");
    expect(m).toContain("Pair again: Play › Set up.");
    expect(m).not.toBe(streamErrorMessage(tr, { code: "refused", detail: "" }));
  });

  it("says a passcode start was cancelled or timed out, not that it cannot be done", () => {
    const cancelled = streamErrorMessage(tr, { code: "passcode_cancelled", detail: "" });
    const timeout = streamErrorMessage(tr, { code: "passcode_timeout", detail: "" });
    expect(cancelled).toContain("passcode");
    expect(timeout).toContain("Press Start");
    expect(cancelled).not.toBe(timeout);
    expect(`${cancelled} ${timeout}`).not.toContain("cannot enter it");
  });

  it("says why a session the PS5 took never started, not just that it stopped (#720)", () => {
    const m = streamErrorMessage(tr, { code: "no_session_id", detail: "the console never sent a session id over ctrl" });
    expect(m).toContain("another PS5 user");
    expect(m).toContain("press Start");
    expect(m).not.toBe(streamErrorMessage(tr, { code: "other", detail: "" }));
  });

  it("after five wrong passcodes says to enter it on the PS5", () => {
    expect(streamErrorMessage(tr, { code: "passcode_too_many", detail: "" })).toBe(
      "Too many wrong passcodes; enter it on the PS5.",
    );
  });
});

describe("a session the PS5 handed to something else", () => {
  it("says it was taken over, not Sony's server words (#769)", () => {
    const m = streamErrorMessage(tr, { code: "console_ended", detail: "Server shutting down" });
    expect(m).toMatch(/took it over/);
    expect(m).not.toMatch(/Server shutting down/);
  });

  it("names the Play Together player who picked the stream's PS5 user on the TV", () => {
    const m = streamErrorMessage(tr, { code: "console_ended", detail: "Server shutting down", guestPicked: 3 });
    expect(m).toBe("Player 3 picked your PS5 user on the TV, so the PS5 ended your stream. Press Start to play again.");
  });

  // #1041: the engine saw the stream's own PS5 user in use on the console after the takeover.
  const took = { code: "console_ended", detail: "Server shutting down" } as const;

  it("says the stream's own user was picked on the PS5, by name when the pairing has one", () => {
    expect(streamErrorMessage(tr, { ...took, sameUser: "picked" }, "Alice")).toBe(
      "Alice was picked on the PS5, the same user this stream uses, so the PS5 ended it. To play on the PS5 while streaming, stream as a second PS5 user.",
    );
    expect(streamErrorMessage(tr, { ...took, sameUser: "picked" }, "  ")).toBe(
      "The user this stream uses was picked on the PS5, so the PS5 ended it. To play on the PS5 while streaming, stream as a second PS5 user.",
    );
  });

  it("says less when the user was already in use before the end", () => {
    const m = streamErrorMessage(tr, { ...took, sameUser: "in_front" }, "Alice");
    expect(m).toMatch(/^The PS5 ended the stream\. Alice, the user this stream uses, is the user in use on the PS5 now/);
    expect(m).not.toMatch(/was picked/);
    expect(streamErrorMessage(tr, { ...took, sameUser: "in_front" })).toMatch(/^The PS5 ended the stream\. The user this stream uses/);
  });

  it("keeps the general takeover words with no evidence, and lets a Play Together player win", () => {
    expect(streamErrorMessage(tr, took, "Alice")).toMatch(/took it over/);
    expect(streamErrorMessage(tr, { ...took, guestPicked: 2, sameUser: "picked" }, "Alice")).toMatch(/^Player 2 picked/);
    expect(sameUserEndMessage(tr, { ...took, guestPicked: 2, sameUser: "picked" })).toBeNull();
    expect(sameUserEndMessage(tr, { code: "lost", detail: "", sameUser: "picked" })).toBeNull();
    expect(sameUserEndMessage(tr, took)).toBeNull();
  });

  it("passes any other reason through as the PS5 gave it", () => {
    const m = streamErrorMessage(tr, { code: "console_ended", detail: "Remote Play turned off" });
    expect(m).toBe("The PS5 ended the stream: Remote Play turned off");
  });
});
