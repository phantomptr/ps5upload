import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("react-router", async (orig) => ({ ...(await orig<typeof import("react-router")>()), useNavigate: () => () => {} }));

import { useRosterStore } from "../state/roster";
import { drive } from "../test-utils/drive";
import { memoryStorage } from "../test-utils/storage";
import { ConsoleSwitcher } from "./ConsoleSwitcher";

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: memoryStorage() }));
  vi.stubGlobal("CSS", { escape: (s: string) => s });
  useRosterStore.setState({ profiles: [{ id: "a", name: "A", host: "10.0.0.1" }, { id: "b", name: "B", host: "10.0.0.2" }], active_id: "a" });
});

it("a press let go outside the list doesn't move a console at the next press", () => {
  const d = drive(ConsoleSwitcher, {});
  const on = (name: string, e: object) => (d.find((p) => typeof p.onPointerDown === "function" && typeof p.onClickCapture === "function")[name] as (e: object) => void)(e);
  const row = (id: string) => ({ dataset: { consoleTab: id }, closest: (sel: string) => (sel === "[data-console-tab]" ? row(id) : null) });
  const menu = { closest: (sel: string) => (sel === "[data-console-tab]" ? row("a") : {}) };
  const list = {
    setPointerCapture: () => {},
    getBoundingClientRect: () => ({ top: 0, bottom: 500 }),
    querySelectorAll: () => [0, 100].map((top) => ({ getBoundingClientRect: () => ({ top, bottom: top + 40 }) })),
  };
  const at = (target: object, clientY: number) => ({ pointerType: "mouse", button: 0, pointerId: 1, target, currentTarget: list, clientY });
  on("onPointerDown", at(row("a"), 20));
  // Released beside the list: no pointerup here. Back over it, no button held.
  on("onPointerMove", at(row("b"), 300));
  d.render();
  on("onPointerDown", at(menu, 20));
  on("onPointerUp", at(menu, 20));
  expect(useRosterStore.getState().profiles.map((p) => p.id)).toEqual(["a", "b"]);
});
