import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("../api/games", async (orig) => ({ ...(await orig<typeof import("../api/games")>()), gamesApi: { installed: async () => [], forget: async () => {} } }));
vi.mock("react-router", async (orig) => ({ ...(await orig<typeof import("react-router")>()), useNavigate: () => () => {} }));

import { AddressChoiceDialog } from "../screens/Connection/useConsoleAddressCommit";
import { useRosterStore } from "../state/roster";
import { drive } from "../test-utils/drive";
import { memoryStorage } from "../test-utils/storage";
import { CommandPalette, openCommandPalette } from "./CommandPalette";

const hosts = () => useRosterStore.getState().profiles.map((p) => [p.name, p.host]);

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: memoryStorage(), location: { origin: "http://x" }, setTimeout, clearTimeout }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { activeElement: null, querySelector: () => null }));
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0));
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("navigator", { clipboard: { readText: async () => "192.168.1.30" }, userAgent: "" });
  useRosterStore.setState({ profiles: [{ id: "a", name: "Pro", host: "192.168.1.20", last_seen_at: 1, wake_credential: "1" }], active_id: "a" });
});
afterEach(() => vi.unstubAllGlobals());

it("an address from the clipboard never takes over a PS5 that was seen: it is asked about", async () => {
  const d = drive(CommandPalette, {});
  openCommandPalette();
  await d.settle();
  const paste = d.find((p) => p.type === "button" && JSON.stringify(p.children, (k, v) => (k.startsWith("_") ? undefined : v)).includes("Paste host"));
  (paste.onClick as () => void)();
  await d.settle();
  expect(hosts()).toEqual([["Pro", "192.168.1.20"]]);
  const ask = d.find((_p, type) => type === AddressChoiceDialog);
  expect(ask.next).toBe("192.168.1.30");
  (ask.onAnswer as (c: string) => void)("add");
  await d.settle();
  expect(hosts()).toEqual([["Pro", "192.168.1.20"], ["PS5 (192.168.1.30)", "192.168.1.30"]]);
});
