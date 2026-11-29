import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DRAG_START_PX, dropTarget, isDrag, moveTarget } from "./consoleTabOrder";
import { useRosterStore, type PS5Profile } from "../state/roster";
import { installStorage } from "../test-utils/storage";

describe("isDrag", () => {
  it("keeps a click a click", () => {
    expect(isDrag(100, 100)).toBe(false);
    expect(isDrag(100, 100 + DRAG_START_PX - 1)).toBe(false);
    expect(isDrag(100, 100 - DRAG_START_PX + 1)).toBe(false);
  });
  it("starts a drag once the pointer has travelled, either way", () => {
    expect(isDrag(100, 100 + DRAG_START_PX)).toBe(true);
    expect(isDrag(100, 100 - DRAG_START_PX)).toBe(true);
  });
});

describe("dropTarget", () => {
  // Three tabs, 100 wide, from x=0.
  const ltr = [50, 150, 250];
  it("is the tab under the pointer", () => {
    expect(dropTarget(ltr, 10)).toBe(0);
    expect(dropTarget(ltr, 149)).toBe(1);
    expect(dropTarget(ltr, 260)).toBe(2);
  });
  it("is the nearest tab when the pointer is past either end", () => {
    expect(dropTarget(ltr, -500)).toBe(0);
    expect(dropTarget(ltr, 5000)).toBe(2);
  });
  it("goes by what is on screen in a right-to-left layout", () => {
    // The first console is the rightmost tab.
    const rtl = [250, 150, 50];
    expect(dropTarget(rtl, 260)).toBe(0);
    expect(dropTarget(rtl, 10)).toBe(2);
  });
  it("has nowhere to drop without tabs", () => {
    expect(dropTarget([], 10)).toBe(-1);
  });
});

describe("moveTarget", () => {
  it("moves one place, and nowhere at the edge", () => {
    expect(moveTarget(1, 3, "left", false)).toBe(0);
    expect(moveTarget(1, 3, "right", false)).toBe(2);
    expect(moveTarget(0, 3, "left", false)).toBeNull();
    expect(moveTarget(2, 3, "right", false)).toBeNull();
  });
  it("means the side as seen in a right-to-left layout", () => {
    expect(moveTarget(0, 3, "left", true)).toBe(1);
    expect(moveTarget(0, 3, "right", true)).toBeNull();
    expect(moveTarget(2, 3, "right", true)).toBe(1);
    expect(moveTarget(2, 3, "left", true)).toBeNull();
  });
  it("has nothing to move with one console or a stale position", () => {
    expect(moveTarget(0, 1, "left", false)).toBeNull();
    expect(moveTarget(0, 1, "right", false)).toBeNull();
    expect(moveTarget(5, 3, "left", false)).toBeNull();
    expect(moveTarget(-1, 3, "right", false)).toBeNull();
  });
});

describe("the order the tabs are put in", () => {
  const KEY = "ps5upload.roster.v1";
  const profiles: PS5Profile[] = ["A", "B", "C"].map((name, i) => ({
    id: `id-${name}`,
    name,
    host: `10.0.0.${i + 1}`,
  }));
  const names = () => useRosterStore.getState().profiles.map((p) => p.name);
  const saved = (): { profiles: { name: string }[]; active_id: string | null } =>
    JSON.parse(localStorage.getItem(KEY) ?? "null");

  beforeEach(() => {
    installStorage();
    useRosterStore.setState({ profiles, active_id: "id-B" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is saved, so the tabs come back in it", () => {
    // Dragging C onto A's place.
    useRosterStore.getState().reorder(2, dropTarget([50, 150, 250], 20));
    expect(names()).toEqual(["C", "A", "B"]);
    expect(saved().profiles.map((p) => p.name)).toEqual(["C", "A", "B"]);
    // "Move right" on C from its menu.
    useRosterStore.getState().reorder(0, moveTarget(0, 3, "right", false)!);
    expect(names()).toEqual(["A", "C", "B"]);
    expect(saved().profiles.map((p) => p.name)).toEqual(["A", "C", "B"]);
  });

  it("keeps the console on show selected", () => {
    useRosterStore.getState().reorder(1, 0);
    expect(useRosterStore.getState().active_id).toBe("id-B");
    expect(saved().active_id).toBe("id-B");
  });

  it("writes nothing for a drop on the tab's own place", () => {
    useRosterStore.getState().reorder(1, dropTarget([50, 150, 250], 150));
    expect(names()).toEqual(["A", "B", "C"]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
