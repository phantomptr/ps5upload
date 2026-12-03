import { afterEach, describe, expect, it } from "vitest";
import { parseConsoleTaskList, resetTitlesRev, titlesRevChanged } from "./consoleTasks";

describe("console tasks titles_rev (#1073)", () => {
  afterEach(() => resetTitlesRev());

  it("reads titles_rev when the engine sends it, and leaves it out otherwise", () => {
    expect(parseConsoleTaskList({ supported: true, tasks: [], titles_rev: 7 }).titlesRev).toBe(7);
    expect(parseConsoleTaskList({ supported: true, tasks: [] }).titlesRev).toBeUndefined();
    expect(parseConsoleTaskList({ titles_rev: "7" }).titlesRev).toBeUndefined();
  });

  it("says the titles changed only when a console's rev moves between replies", () => {
    expect(titlesRevChanged("10.0.0.2", 3)).toBe(false); // first reply: nothing to compare
    expect(titlesRevChanged("10.0.0.2", 3)).toBe(false);
    expect(titlesRevChanged("10.0.0.2", 4)).toBe(true);
    expect(titlesRevChanged("10.0.0.2", 4)).toBe(false);
    // another console keeps its own count
    expect(titlesRevChanged("10.0.0.3", 9)).toBe(false);
    // an older engine or helper that does not say: never a change
    expect(titlesRevChanged("10.0.0.2", undefined)).toBe(false);
    expect(titlesRevChanged("10.0.0.2", 4)).toBe(false);
  });
});
