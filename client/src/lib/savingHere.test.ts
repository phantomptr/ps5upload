import { describe, expect, it } from "vitest";

import { savingHere, savingHereText, savingOfEntry, savingPhase } from "./savingHere";

describe("a download this computer is still saving", () => {
  it("is read from the engine's fields, and only while it says so", () => {
    expect(savingHere({ saving: true, save_files_left: 1200, save_files_total: 2000 })).toEqual({ left: 1200, total: 2000 });
    expect(savingHere({ saving: true })).toEqual({ left: 0, total: 0 });
    expect(savingHere({ saving: false, save_files_left: 3, save_files_total: 3 })).toBeUndefined();
    expect(savingHere({})).toBeUndefined();
    expect(savingHere({ reading_folder: true })).toEqual({ left: 0, total: 0, reading: true });
    expect(savingHere(null)).toBeUndefined();
  });

  it("names this computer, and how many files are left when there is something to count", () => {
    expect(savingHereText({ left: 1200, total: 2000 })).toBe("Saving on this computer… 1,200 of 2,000 files left");
    expect(savingHereText({ left: 0, total: 2000 })).toBe("Saving on this computer…");
    expect(savingHereText({ left: 1, total: 1 })).toBe("Saving on this computer…");
  });

  it("survives the way through an Activity entry", () => {
    const saving = { left: 7, total: 20 };
    expect(savingOfEntry(savingPhase(saving))).toEqual(saving);
    expect(savingOfEntry(savingPhase(undefined))).toBeUndefined();
    const reading = { left: 0, total: 0, reading: true as const };
    expect(savingOfEntry(savingPhase(reading))).toEqual(reading);
    expect(savingHereText(reading)).toBe("The PS5 is reading the folder…");
    expect(savingOfEntry({ phase: "finalizing", filesFinalized: 1, filesFinalizingTotal: 2 })).toBeUndefined();
  });
});
