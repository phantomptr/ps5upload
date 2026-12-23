import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { consoleMenuItems, consoleShortcut } from "./ConsoleSwitcher";
import { consoleInitials } from "./ConsoleAvatar";
import { ConsoleNameEditor } from "../components/ConsoleNameEditor";
import { CONSOLE_NAME_MAX } from "../state/roster";
import { staticTranslator } from "../lib/trStatic";

function menu(index: number, count: number) {
  const calls: string[] = [];
  const items = consoleMenuItems({
    tr: staticTranslator,
    index,
    count,
    onRename: () => calls.push("rename"),
    onMove: (to) => calls.push(`move:${to}`),
    onAdd: () => calls.push("add"),
    onRemove: () => calls.push("remove"),
  });
  return { items, calls };
}

describe("a console's menu", () => {
  it("offers Rename first and Remove last", () => {
    const { items } = menu(1, 3);
    expect(items.map((i) => i.label)).toEqual(["Rename", "Move up", "Move down", "Add a PS5", "Remove"]);
    expect(items[4].destructive).toBe(true);
  });

  it("each item does its own thing, and the moves keep their edges", () => {
    const { items, calls } = menu(0, 3);
    items.forEach((i) => {
      if (!i.disabled) i.onSelect();
    });
    expect(items[1].disabled).toBe(true); // nothing above the first
    expect(calls).toEqual(["rename", "move:1", "add", "remove"]);
    expect(menu(2, 3).items[2].disabled).toBe(true);
  });

  it("with one console there is nothing to move", () => {
    expect(menu(0, 1).items.map((i) => i.label)).toEqual(["Rename", "Add a PS5", "Remove"]);
  });
});

describe("a console's letters", () => {
  it.each([
    ["Living Room PS5", "LR"],
    ["PS5Pro", "Pr"],
    ["PS5 Fat", "Fa"],
    ["PlayStation 5", "5"],
    ["PS5", "PS"],
    ["PS5 (192.168.0.23)", "23"],
    ["リビング", "リビ"],
    ["", "PS"],
  ])("%s -> %s", (name, letters) => expect(consoleInitials(name)).toBe(letters));
});

describe("Alt and a number", () => {
  const key = (code: string, more = {}) =>
    consoleShortcut({ code, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, ...more });
  it("counts from one, whatever character the layout makes of it", () => {
    expect(key("Digit1")).toBe(0);
    expect(key("Digit9")).toBe(8);
    expect(key("Digit0")).toBeNull();
    expect(key("KeyA")).toBeNull();
  });
  it("leaves other combinations alone", () => {
    expect(key("Digit1", { altKey: false })).toBeNull();
    expect(key("Digit1", { ctrlKey: true })).toBeNull();
    expect(key("Digit1", { metaKey: true })).toBeNull();
  });
});

describe("console name field", () => {
  const html = renderToStaticMarkup(
    <ConsoleNameEditor name="Living room" host="192.168.0.5" onSave={() => {}} onCancel={() => {}} testId="t" />,
  );

  it("starts with the current name, and says what an empty one becomes", () => {
    expect(html).toContain('value="Living room"');
    expect(html).toContain('placeholder="PS5 (192.168.0.5)"');
    expect(html).toContain("Leave it empty to use PS5 (192.168.0.5)");
  });

  it("is labelled for a screen reader, and its buttons too", () => {
    expect(html).toContain('aria-label="New name for Living room"');
    expect(html).toContain('aria-label="Save"');
    expect(html).toContain('aria-label="Cancel"');
  });

  it("takes no more than the longest name", () => {
    expect(html).toContain(`maxLength="${CONSOLE_NAME_MAX}"`);
  });
});
