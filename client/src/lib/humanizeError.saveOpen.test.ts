// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { humanizeCaught, humanizePs5Error } from "./humanizeError";
import en from "../i18n/locales/en";

// "A save is open in Save Data. Close it first." told nobody what was open or how to close it.
describe("a save left open on the Save Data screen", () => {
  const said = en.err_save_open_close_first
    .replace(/\{screen\}/g, en.saves_title)
    .replace(/\{close\}/g, en.saves_close)
    .replace(/\{open\}/g, en.saves_open_v2);

  it("says what is open, where, and what to press", () => {
    expect(said).toContain('"Open" button on the Save Data screen');
    expect(said).toContain('go to Save Data and press "Close & write back"');
    expect(said).not.toMatch(/\{\w+\}/);
    expect(humanizePs5Error("A save is open in Save Data. Close it first.")).toBe(said);
    expect(humanizeCaught(new Error("A save is open in Save Data. Close it first, then restore."))).toBe(said);
    // As it arrives from the engine, wrapped.
    expect(humanizeCaught("engine HTTP 409: A save is open in Save Data. Close it first.")).toBe(said);
  });

  it("is what both of the engine's refusals are read as", () => {
    const engine = new URL("../../../engine/crates/ps5upload-engine/src/", import.meta.url);
    const texts = [
      /const OPEN_ERROR: &str = "([^"]+)";/.exec(readFileSync(new URL("save_copy.rs", engine), "utf8") as string)?.[1],
      /const SAVE_OPEN_ERROR: &str =\s*"([^"]+)";/.exec(
        readFileSync(new URL("save_backup.rs", engine), "utf8") as string,
      )?.[1],
    ];
    for (const text of texts) {
      expect(text).toBeTruthy();
      expect(humanizePs5Error(text!)).toBe(said);
    }
  });

  it("leaves a running game's own message alone", () => {
    const running = "CUSA00001 is running on the PS5. Close the game, then try again.";
    expect(humanizePs5Error(running)).not.toBe(said);
  });
});
