import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { SendTextView, type SendTextViewProps } from "./SendTextHost";

const noop = () => {};
const SETUP = {
  err: null,
  max_chars: 10,
  layouts: [
    { id: "us", cant_type: "" },
    { id: "de", cant_type: "^`" },
  ],
  ps5_layout: "de",
};

function html(patch: Partial<SendTextViewProps> = {}): string {
  return renderToStaticMarkup(
    <SendTextView
      name="Living room"
      setup={SETUP}
      layout="de"
      text="a/b"
      enter={false}
      state={null}
      error={null}
      typing={false}
      onText={noop}
      onLayout={noop}
      onEnter={noop}
      onSend={noop}
      onStop={noop}
      onRetry={noop}
      onClose={noop}
      {...patch}
    />,
  );
}
const sendOff = (h: string) => /<button[^>]*disabled=""[^>]*data-testid="send-text-send"|<button[^>]*data-testid="send-text-send"[^>]*disabled=""/.test(h);

describe("Send text to the PS5", () => {
  it("ready: Send is on, Enter afterwards is off, the PS5's own keyboard type is said", () => {
    const h = html();
    expect(sendOff(h)).toBe(false);
    expect(h).not.toContain('checked=""');
    expect(h).toContain("The PS5 says: German.");
    expect(h).toContain("On Living room");
  });

  it("a character the keyboard type can't type is named, and Send is off", () => {
    const h = html({ text: "a^é" });
    expect(h).toContain("t type: ^ é.");
    expect(sendOff(h)).toBe(true);
    // The same text on another keyboard type: only what isn't on any keyboard is left.
    expect(html({ text: "a^é", layout: "us" })).toContain("t type: é.");
  });

  it("too long, nothing typed, no keyboard type, or not asked yet: Send is off", () => {
    const long = html({ text: "12345678901" });
    expect(long).toContain("At most 10 characters. This is 11.");
    expect(sendOff(long)).toBe(true);
    expect(sendOff(html({ text: "" }))).toBe(true);
    expect(sendOff(html({ layout: "" }))).toBe(true);
    expect(html({ layout: "" })).toContain("Choose…");
    expect(sendOff(html({ setup: null }))).toBe(true);
  });

  it("typing: how far, and Stop instead of Send", () => {
    const h = html({ typing: true, state: { state: "typing", typed: 1, total: 3, err: null } });
    expect(h).toContain("1 of 3 characters typed");
    expect(h).toContain('data-testid="send-text-stop"');
    expect(h).not.toContain('data-testid="send-text-send"');
  });

  it("not possible on this PS5: says so, points to Play, and Send stays off", () => {
    const h = html({ setup: { ...SETUP, err: "vinput_unsupported" }, error: "vinput_unsupported" });
    expect(h).toContain("has no virtual keyboard");
    expect(h).toContain("start Play");
    expect(h).toContain('data-testid="send-text-retry"');
    expect(sendOff(h)).toBe(true);
  });

  it("broken off: why, and what is on the TV already", () => {
    const h = html({ state: { state: "failed", typed: 2, total: 3, err: "vinput_taken" } });
    expect(h).toContain("Another device is using");
    expect(h).toContain("Stopped after 2 of 3 characters");
    expect(html({ state: { state: "done", typed: 3, total: 3, err: null }, text: "" })).toContain("Typed. Check it on the TV.");
  });
});
