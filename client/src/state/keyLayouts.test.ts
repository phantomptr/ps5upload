import { expect, it } from "vitest";

import { readKept } from "./keyLayouts";

it("key layouts come back from storage, damaged ones left out (#1200)", () => {
  const k = { label: "A", press: ["KeyA"], x: 0, y: 0, w: 10, h: 10 };
  expect(readKept(null)).toEqual({ mine: [], chosen: "" });
  expect(readKept("{")).toEqual({ mine: [], chosen: "" });
  expect(readKept(JSON.stringify({ mine: [{ id: "a", name: "N", up: [k], side: [] }, { id: "b" }, null], chosen: "a" }))).toEqual({
    mine: [{ id: "a", name: "N", up: [k], side: [] }],
    chosen: "a",
  });
  expect(readKept(JSON.stringify({ mine: [], chosen: "gone" })).chosen).toBe("");
  expect(readKept(JSON.stringify({ mine: [], chosen: "game" })).chosen).toBe("game");
});
