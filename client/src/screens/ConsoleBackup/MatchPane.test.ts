import { beforeEach, expect, it, vi } from "vitest";

const { copySaveToConsole } = vi.hoisted(() => ({ copySaveToConsole: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../api/saveShare", async (orig) => ({ ...(await orig<typeof import("../../api/saveShare")>()), copySaveToConsole }));

import { drive } from "../../test-utils/drive";
import { useSaveCopyRuns } from "../../state/saveCopyRun";
import { Saves } from "./MatchPane";

const save = (n: number) => ({ kind: "ps5", title_id: `PPSA0000${n}`, user_id: 1, path: `/user/${n}`, size: 1 });
const users = [{ uid: 1, uid_hex: "1", username: "Me", slot: 0 }];
const none = { titles: [], library: [], partial: false };
const props = {
  from: "10.0.0.2",
  targetName: "Fat",
  result: { from: { games: none, saves: [save(1), save(2), save(3)], users }, to: { games: none, saves: [], users }, target: "10.0.0.3" },
} as unknown as Parameters<typeof Saves>[0];

beforeEach(() => {
  useSaveCopyRuns.setState({ byPair: {} });
  copySaveToConsole.mockReset();
  copySaveToConsole.mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 1));
    return {};
  });
});

it("copying goes on while another page is on show", async () => {
  const d = drive(Saves, props);
  const copy = () => (d.find((p) => p["data-testid"] === "match-copy-saves").onClick as () => void)();
  copy();
  d.hide();
  await vi.waitFor(() => expect(copySaveToConsole).toHaveBeenCalledTimes(3));
  await new Promise((r) => setTimeout(r, 10));
  d.show();
  expect(d.has((p) => p["data-testid"] === "match-saves")).toBe(false);
  expect(copySaveToConsole.mock.calls.map((c) => c[0].from_path)).toEqual(["/user/1", "/user/2", "/user/3"]);
});

it("Stop ends it after the save it is at, and the rest can still be copied", async () => {
  const d = drive(Saves, props);
  (d.find((p) => p["data-testid"] === "match-copy-saves").onClick as () => void)();
  d.render();
  (d.find((p) => typeof p.onStop === "function").onStop as () => void)();
  await vi.waitFor(() => expect(Object.values(useSaveCopyRuns.getState().byPair)[0].over).toBe(true));
  d.render();
  expect(copySaveToConsole).toHaveBeenCalledTimes(1);
  expect(d.find((p) => p["data-testid"] === "match-copy-saves").children).toBe("Copy saves (2)");
});
