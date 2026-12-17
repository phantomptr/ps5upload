import { describe, expect, it } from "vitest";

import type { SaveEntry } from "../../api/ps5";
import { convertStep, type ConvertState } from "./ConvertDialog";

const digital = { title_id: "CUSA05678", user_id: 1, path: "/p", size: 1, mtime: 1, kind: "ps4" } as SaveEntry;

describe("convertStep", () => {
  it("walks pick → confirm → busy → done, and back from a failure", () => {
    let s: ConvertState = { step: "pick" };
    s = convertStep(s, { type: "pick", target: digital });
    expect(s).toEqual({ step: "confirm", target: digital });
    expect(convertStep(s, { type: "back" })).toEqual({ step: "pick" });
    s = convertStep(s, { type: "start" });
    expect(s.step).toBe("busy");
    // A second start or a back while it runs changes nothing.
    expect(convertStep(s, { type: "start" })).toBe(s);
    expect(convertStep(s, { type: "back" })).toBe(s);
    expect(convertStep(s, { type: "done" })).toEqual({ step: "done", target: digital });
    const failed = convertStep(s, { type: "failed", error: "is running" });
    expect(failed).toEqual({ step: "failed", target: digital, error: "is running" });
    expect(convertStep(failed, { type: "back" })).toEqual({ step: "pick" });
  });
});
