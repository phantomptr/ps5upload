import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
  useLangStore: (pick: (s: { lang: string }) => unknown) => pick({ lang: "en" }),
}));

import type { LanguageGroup } from "../../api/fpkg";
import { LeaveOutLanguages, languageName, pickedNames, savedBytes } from "./LeaveOutLanguages";

const found: LanguageGroup[] = [
  { code: "de", name: "German", files: 3, bytes: 5_000_000_000, examples: ["lang_de_voice.archive"] },
  { code: "fr", name: "French", files: 2, bytes: 3_000_000_000, examples: ["lang_fr_voice.archive"] },
  { code: "pt-BR", name: "Portuguese (Brazil)", files: 1, bytes: 100, examples: [] },
];

describe("Leave out languages (#1221)", () => {
  it("is collapsed, with nothing picked and nothing looked up until asked", () => {
    const html = renderToStaticMarkup(<LeaveOutLanguages source="/g" picked={[]} onChange={() => {}} />);
    expect(html).toMatch(/<details[^>]*data-testid="leave-out-languages"/);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(html).toContain("Leave out languages (advanced)");
    expect(html).toContain("Find languages");
    // The risk is said before anything is ticked.
    expect(html).toContain("the game may crash, freeze while loading, or have no voices or text");
    expect(html).toContain("A game update may fail");
    expect(html).not.toContain("leave-out-languages-list");
    expect(html).not.toContain("Leaving out:");
  });

  it("says in its title what is left out once something is ticked", () => {
    const html = renderToStaticMarkup(<LeaveOutLanguages source="/g" picked={["fr"]} onChange={() => {}} />);
    expect(html).toContain("Leaving out: French");
  });

  it("names languages in the app's language and adds up what they save", () => {
    expect(languageName("fr", "French", "de")).toBe("Französisch");
    expect(languageName("zz", "Fallback", "en")).toBe("Fallback");
    expect(pickedNames(["de", "fr"], found, "en")).toBe("German, French");
    expect(savedBytes(["de", "fr"], found)).toBe(8_000_000_000);
    expect(savedBytes([], found)).toBe(0);
  });
});
