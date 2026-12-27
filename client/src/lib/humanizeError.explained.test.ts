import { beforeAll, describe, expect, it } from "vitest";

import { ensureLocale } from "../i18n";
import { LANGUAGES, useLangStore } from "../state/lang";
import { humanizePs5Error } from "./humanizeError";
import { installSpaceFailureText } from "./installSpace";

// The queue shows humanizePs5Error's text and keeps the rest under "raw error". What lib/installSpace
// said about a refusal was replaced by the general words for its code ("send the latest helper").

const GB = 1e9;
const CODES = LANGUAGES.map((l) => l.code);
const short = [{ kind: "m2", path: "/mnt/ext1", freeBytes: 5 * GB }] as unknown as Parameters<typeof installSpaceFailureText>[1];

describe("a refused install that is explained already", () => {
  beforeAll(async () => {
    await Promise.all(CODES.map((l) => ensureLocale(l)));
  });

  it.each(CODES)("stays as it is (%s)", (lang) => {
    useLangStore.setState({ lang });
    for (const code of [0x80b22410, 0x80b21104]) {
      const text = installSpaceFailureText(code, short, 200 * GB);
      expect(text).toBeTruthy();
      expect(humanizePs5Error(text as string, code)).toBe(text);
    }
    const gone = installSpaceFailureText(0x80b22410, [], 0) as string;
    expect(humanizePs5Error(gone, 0x80b22410)).toBe(gone);
    useLangStore.setState({ lang: "en" });
  });

  it("leaves the general words for a code nobody explained", () => {
    expect(humanizePs5Error("sony refused", 0x80b2ffff)).toMatch(/refused to install this package/);
  });
});

describe("a save the game never stopped writing to", () => {
  it("says so, and what to do", () => {
    const raw = "save_keeps_changing: the game kept writing to this save while it was copied (sdimg_A); nothing was backed up";
    expect(humanizePs5Error(raw)).toMatch(/^The game kept writing .* Close the game/);
  });
});
