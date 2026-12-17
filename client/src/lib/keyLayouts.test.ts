import { describe, expect, it } from "vitest";

import { fromText, KeyHolder, keysFor, knownCode, PICK_CODES, placed, readLayout, READY_MADE, toText, type LayoutKey } from "./keyLayouts";

const key = (over: Partial<LayoutKey> = {}): LayoutKey => ({ label: "Copy", press: ["ControlLeft", "KeyC"], x: 10, y: 20, w: 20, h: 10, ...over });

describe("key layouts (#1200)", () => {
  it("every ready-made key is one the PS5 knows, on the area, over no other", () => {
    for (const l of READY_MADE)
      for (const way of ["up", "side"] as const) {
        const keys = keysFor(l, way);
        expect(keys.length).toBeGreaterThan(5);
        for (const k of keys) {
          expect(k.press.every(knownCode), k.label).toBe(true);
          expect(placed(k), `${l.id} ${way} ${k.label}`).toEqual(k);
        }
        for (const [i, a] of keys.entries())
          for (const b of keys.slice(i + 1))
            expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${l.id} ${way}: ${a.label} and ${b.label}`).toBe(true);
      }
    expect(PICK_CODES).toContain("KeyA");
    expect(PICK_CODES).toContain("F12");
    expect(PICK_CODES).toContain("ControlLeft");
  });

  it("comes back from its text as it was, with words around it and lines broken", () => {
    const l = { id: "a", name: "Mein Spiel 日本", up: [key()], side: [] };
    const text = toText(l);
    expect(text).toMatch(/^PS5KEYS1:[A-Za-z0-9_-]+$/);
    expect(fromText(`try this\n${text.slice(0, 40)}\n${text.slice(40)}`, "b")).toEqual({ ...l, id: "b" });
    expect(fromText(`${text}\nhave fun with it`, "b")).toEqual({ ...l, id: "b" });
  });

  it("keeps only what it knows of a stranger's layout", () => {
    const l = readLayout(
      {
        name: "x‮evil\n" + "n".repeat(99),
        up: [key({ press: ["KeyA", "rm -rf", "KeyA", "__proto__"], x: 999, w: 1e9, label: "" }), { press: ["toString"] }, null, 5],
        side: "no",
      },
      "i",
    )!;
    expect(l.up).toEqual([{ label: "A", press: ["KeyA"], x: 0, y: 20, w: 100, h: 10 }]);
    expect(l.side).toEqual([]);
    expect(l.name.startsWith("xeviln")).toBe(true);
    expect(l.name).toHaveLength(40);
    for (const bad of ["", "hello", "PS5KEYS1:", "PS5KEYS1:!!!!", `PS5KEYS1:${btoa("[]")}`, `PS5KEYS1:${"A".repeat(50_000)}`]) expect(fromText(bad, "i"), bad.slice(0, 20)).toBeNull();
  });

  it("uses the other way's keys until this way has its own", () => {
    const l = { id: "a", name: "", up: [key()], side: [] as LayoutKey[] };
    expect(keysFor(l, "side")).toEqual([key()]);
    expect(keysFor(null, "up")).toEqual([]);
  });

  it("holds a combination in order and lets go backwards; a shared key goes up with the last finger", () => {
    const sent: string[] = [];
    const h = new KeyHolder({ key: (c, d) => sent.push(`${c}${d ? "+" : "-"}`), button: (b, d) => sent.push(`mouse${b}${d ? "+" : "-"}`) });
    h.down(1, ["ControlLeft", "KeyC"]);
    h.down(2, ["ControlLeft", "KeyV"]);
    h.up(1);
    h.up(1);
    h.down(3, ["MouseRight"]);
    h.letGo();
    expect(sent).toEqual(["ControlLeft+", "KeyC+", "KeyV+", "KeyC-", "mouse2+", "KeyV-", "ControlLeft-", "mouse2-"]);
  });
});
