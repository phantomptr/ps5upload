import { describe, expect, it } from "vitest";

import { cantType, cleanPaste, layoutName, sendTextErrorText, showChar } from "./sendText";
import type { Translator } from "../state/lang";

const tr = ((_k: string, vars: Record<string, string | number> | undefined, fallback: string) =>
  fallback.replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k]))) as unknown as Translator;

describe("send text: what a keyboard can't type", () => {
  const de = { id: "de", cant_type: "^`" };
  it("names each character once: the layout's own, and all that is not ASCII", () => {
    expect(cantType("http://nas:8080/a_b?c=d&e@f", de)).toEqual([]);
    expect(cantType("a^b^c`", de)).toEqual(["^", "`"]);
    expect(cantType("é😀\u00a0a\nb", de)).toEqual(["é", "😀", "\u00a0", "\n"]);
  });
  it("shows what can't be seen", () => {
    expect(["\n", "\t", "\u00a0", "é"].map(showChar)).toEqual(["↵", "⇥", "␣", "é"]);
  });
  it("drops the line break a copied line ends in, not one inside", () => {
    expect(cleanPaste("/data/x\r\n")).toBe("/data/x");
    expect(cleanPaste("a\nb")).toBe("a\nb");
  });
});

describe("send text: words", () => {
  it("names layouts in the app's language, and in English when that fails", () => {
    expect(layoutName("de", "en")).toBe("German");
    expect(layoutName("de", "fr")).toBe("allemand");
    expect(layoutName("uk", "not a language")).toBe("English (UK)");
  });
  it("says who has the keyboard, and where to type instead", () => {
    expect(sendTextErrorText(tr, "rp_session_owns_input")).toContain("Play is showing this PS5");
    expect(sendTextErrorText(tr, "in_use_here")).toContain("Touchpad & keyboard");
    expect(sendTextErrorText(tr, "in_use_elsewhere")).toContain("Another device");
    expect(sendTextErrorText(tr, "vinput_taken")).toContain("Another device");
    expect(sendTextErrorText(tr, "vinput_unsupported")).toContain("start Play");
    expect(sendTextErrorText(tr, "vinput_needs_loader")).toContain("9021");
    expect(sendTextErrorText(tr, "unreachable")).toContain("helper isn't running");
    expect(sendTextErrorText(tr, "odd")).toContain("(odd)");
  });
});
