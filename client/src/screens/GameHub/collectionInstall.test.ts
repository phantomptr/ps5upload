import { expect, it, vi } from "vitest";

vi.mock("../../state/consoleQueueBridge", () => ({ enqueueInstall: vi.fn() }));
vi.mock("../../state/collection", () => ({ loadConsoleStates: vi.fn() }));

import type { CollectionOffer } from "../../api/collection";
import { offerLabel } from "./collectionInstall";

it("a queue row names the version in full", () => {
  const label = (category: string, version: string) =>
    offerLabel({ title: "G" }, { category, version } as unknown as CollectionOffer);
  expect(label("gp", "1.2.1")).toBe("G · Update 01.002.001");
  expect(label("gd", "1.2.1")).toBe("G 01.002.001");
  expect(label("gp", "1.06")).toBe("G · Update 1.06");
  expect(label("gd", "")).toBe("G");
});
