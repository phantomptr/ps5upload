import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { consoleTabMenuItems } from "./ConsoleTabs";
import { ConsoleNameEditor } from "../components/ConsoleNameEditor";
import { CONSOLE_NAME_MAX } from "../state/roster";
import { staticTranslator } from "../lib/trStatic";

// #1061: a console is renamed from its tab's menu, beside Move left, Move right and Remove.

function menu(index: number, count: number, rtl = false) {
  const calls: string[] = [];
  const items = consoleTabMenuItems({
    tr: staticTranslator,
    index,
    count,
    rtl,
    onRename: () => calls.push("rename"),
    onMove: (to) => calls.push(`move:${to}`),
    onRemove: () => calls.push("remove"),
  });
  return { items, calls };
}

describe("console tab menu", () => {
  it("offers Rename first, then Move left, Move right and Remove", () => {
    const { items } = menu(1, 3);
    expect(items.map((i) => i.label)).toEqual(["Rename", "Move left", "Move right", "Remove"]);
    expect(items.map((i) => i.testId)).toEqual([
      "console-tab-rename",
      "console-tab-move-left",
      "console-tab-move-right",
      "console-tab-remove",
    ]);
    expect(items[0].disabled).toBeFalsy();
    expect(items[3].destructive).toBe(true);
  });

  it("each item does its own thing, and the moves keep their edges", () => {
    const { items, calls } = menu(0, 3);
    items.forEach((i) => {
      if (!i.disabled) i.onSelect();
    });
    expect(items[1].disabled).toBe(true); // nothing left of the first tab
    expect(calls).toEqual(["rename", "move:1", "remove"]);
  });

  it("with one console there is nothing to move, but it can still be renamed", () => {
    expect(menu(0, 1).items.map((i) => i.label)).toEqual(["Rename", "Remove"]);
  });

  it("right-to-left swaps which way a move goes", () => {
    const { items, calls } = menu(1, 3, true);
    items[1].onSelect();
    expect(calls).toEqual(["move:2"]);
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
