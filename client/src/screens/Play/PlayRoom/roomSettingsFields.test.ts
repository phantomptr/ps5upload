import { describe, expect, it } from "vitest";

import { afterRefusedSave } from "../../Settings/PlayTogetherSettings";
import { nameToSave } from "./RoomSettings";

describe("a room name field saves only what was typed", () => {
  it("left as it was shown, it writes nothing, whatever the engine's name is by now", () => {
    // The field was first shown "Old"; the engine's name is "New" now; nothing was typed.
    expect(nameToSave(null, "New")).toBeNull();
  });

  it("saves a typed name, trimmed; not one that is the saved one, bad, or empty where one is needed", () => {
    expect(nameToSave(" Couch night ", "Old")).toBe("Couch night");
    expect(nameToSave("Old ", "Old")).toBeNull();
    expect(nameToSave("www.example.com", "Old", { bad: true })).toBeNull();
    expect(nameToSave("  ", "Old")).toBeNull();
    // "Your name" emptied goes back to its default.
    expect(nameToSave("", "Sam", { emptyOk: true })).toBe("");
    expect(nameToSave("", "", { emptyOk: true })).toBeNull();
  });
});

describe("a switch the engine refused", () => {
  it("goes back to what it showed, unless something newer shows already", () => {
    const before = { invites: "anywhere" };
    const shown = { invites: "wifi" };
    expect(afterRefusedSave(shown, shown, before)).toBe(before);
    const newer = { invites: "wifi", upnp: true };
    expect(afterRefusedSave(newer, shown, before)).toBe(newer);
  });
});
