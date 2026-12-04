import { describe, expect, it } from "vitest";

import { confirmInitialFocus, startingChoice } from "./ConfirmDialog";

describe("where a confirm dialog opens", () => {
  it("on the affirmative button, so Enter confirms, unless the action is destructive", () => {
    expect(confirmInitialFocus(undefined)).toBe("confirm");
    expect(confirmInitialFocus(false)).toBe("confirm");
  });
  it("on Cancel for a destructive action: a held Enter must not delete", () => {
    expect(confirmInitialFocus(true)).toBe("cancel");
  });
});

describe("which choice a choose dialog opens on", () => {
  const choices = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
  it("the current setting when given, else the first", () => {
    expect(startingChoice(choices, "b")).toBe("b");
    expect(startingChoice(choices)).toBe("a");
    expect(startingChoice(choices, "gone")).toBe("a");
    expect(startingChoice([])).toBe("");
  });
});
