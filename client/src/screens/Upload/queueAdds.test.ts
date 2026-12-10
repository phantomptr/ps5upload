import { describe, expect, it, vi } from "vitest";

import type { AddQueueItem } from "../../state/uploadQueue";
import { addAllToQueue } from "./queueAdds";

const item = (name: string) => ({ displayName: name }) as unknown as AddQueueItem;

describe("adding to the queue from the Upload screen", () => {
  it("answers the ids of the rows added", () => {
    let n = 0;
    expect(addAllToQueue(() => `id${++n}`, [item("a"), item("b")])).toEqual(["id1", "id2"]);
  });

  it("answers null when the queue takes nothing (another tab of this browser runs it)", () => {
    // What the store's `add` answers in a tab that is not the runner.
    const add = vi.fn(() => undefined);
    expect(addAllToQueue(add, [item("a"), item("b")])).toBeNull();
    // Stops at the first refusal: the rest would be refused too.
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("adding nothing is not a refusal", () => {
    expect(addAllToQueue(() => "x", [])).toEqual([]);
  });
});
