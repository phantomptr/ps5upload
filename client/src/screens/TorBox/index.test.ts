import { describe, expect, it } from "vitest";
import { formatSize } from "./index";

describe("formatSize", () => {
  it("shows a size in the largest unit that keeps it under 1024", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(24 * 1024 ** 3)).toBe("24 GB");
    expect(formatSize(1536 * 1024 ** 2)).toBe("1.5 GB");
  });

  it("shows a dash when the size is unknown", () => {
    expect(formatSize(0)).toBe("—");
    expect(formatSize(-1)).toBe("—");
  });
});
