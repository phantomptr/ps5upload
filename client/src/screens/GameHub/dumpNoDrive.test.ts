import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("react-router", async (orig) => ({ ...(await orig<typeof import("react-router")>()), useNavigate: () => () => {} }));
vi.mock("../../api/ps5", async (orig) => ({
  ...(await orig<typeof import("../../api/ps5")>()),
  listVolumes: vi.fn(async () => {
    throw new Error("no answer");
  }),
}));

import { drive } from "../../test-utils/drive";
import { DumpOptions } from "./DumpThisGame";

it("This computer can be picked when the PS5's drives can't be read", async () => {
  const pick = async (titleId: string) => {
    const d = drive(DumpOptions, { host: "10.0.0.2", titleId, name: "Game" });
    await d.settle();
    return d.find((p) => Array.isArray(p.options)).disabled;
  };
  expect(await pick("PPSA01234")).toBe(false);
  // A PS4 game only goes to a drive.
  expect(await pick("CUSA01234")).toBe(true);
});
