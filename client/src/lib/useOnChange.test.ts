import { describe, expect, it } from "vitest";

/**
 * A page that is left stays mounted in a hidden <Activity>, and its effects run again when it comes
 * back. An effect that does nothing but clear state "when the console changes" then also clears it
 * on a plain return. `useOnChange` is for that; these are the places where clearing again is right.
 */
const CLEARS_AGAIN: Record<string, string> = {
  "components/CommandPalette.tsx": "over every page, never hidden with one",
  "components/GameIcon.tsx": "a cover that failed is tried again",
  "layout/RemotePlayMini.tsx": "over every page, never hidden with one",
  "screens/Collection/CollectionCover.tsx": "a cover that failed is tried again",
  "screens/Connection/PowerControl.tsx": "read again at once by its poll, also during an upload",
  "screens/Hush/index.tsx": "read again at once",
  "screens/InstallPackage/useTitlesOnConsole.ts": "read again at once: an install may have finished",
  "screens/Play/PlayRoom/RoomReadyChecklist.tsx": "read again at once",
  "screens/Saves/SaveSyncPrompt.tsx": "over every page, never hidden with one",
};

const SOURCES = import.meta.glob(
  ["../{components,layout,lib,screens}/**/*.{ts,tsx}", "./**/*.{ts,tsx}", "!../**/*.test.{ts,tsx}", "!./**/*.test.{ts,tsx}"],
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;
const EMPTY = String.raw`(?:null|undefined|false|0|""|''|\[\]|\{\}|EMPTY\w*|new (?:Set|Map)(?:<[^>]*>)?\(\))`;
const CLEAR = String.raw`(?:set[A-Z]\w*\(${EMPTY}\)|\w+\.current(?:\+\+| = [^;]+))`;
/** `useEffect(() => setX(null), [dep])` or `useEffect(() => { setX(null); setY([]); }, [dep])`. */
const CLEARING_EFFECT = new RegExp(
  String.raw`\buse(?:Layout)?Effect\(\(\) => (?:\{((?:\s*${CLEAR};)+)\s*\}|(${CLEAR})),\s*\[[^\]\s][^\]]*\]\s*,?\s*\)`,
  "g",
);

function clearingEffects(source: string): string[] {
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  return [...code.matchAll(CLEARING_EFFECT)].filter((m) => /\bset[A-Z]/.test(m[1] ?? m[2])).map((m) => m[0]);
}

describe("effects that only clear state", () => {
  it("are found in both shapes, and other effects are not", () => {
    expect(clearingEffects("useEffect(() => setResult(null), [titleId]);")).toHaveLength(1);
    expect(clearingEffects("useEffect(() => {\n  // why\n  gen.current++;\n  setA(null);\n  setB(new Set());\n}, [host]);")).toHaveLength(1);
    // Once on mount, a guard, a load: not this mistake.
    expect(clearingEffects("useEffect(() => { setA(null); }, []);")).toHaveLength(0);
    expect(clearingEffects("useEffect(() => { if (x) return; setA(null); }, [host]);")).toHaveLength(0);
    expect(clearingEffects("useEffect(() => { setA(null); void load(); }, [host]);")).toHaveLength(0);
    expect(clearingEffects("useOnChange(host, () => setA(null));")).toHaveLength(0);
  });

  it("use useOnChange, so coming back to a page keeps what was there", () => {
    // Enough files to mean it: a pattern that matches nothing would pass quietly.
    expect(Object.keys(SOURCES).length).toBeGreaterThan(500);
    const found = Object.entries(SOURCES)
      .filter(([, source]) => clearingEffects(source).length > 0)
      .map(([path]) => path.replace(/^\.\.\//, "").replace(/^\.\//, "lib/"))
      .sort();
    expect(found).toEqual(Object.keys(CLEARS_AGAIN).sort());
  });
});
