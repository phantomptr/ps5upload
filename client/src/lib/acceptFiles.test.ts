import { afterEach, expect, it, vi } from "vitest";

import { acceptFiles } from "./platform";

afterEach(() => vi.unstubAllGlobals());

const on = (userAgent: string, maxTouchPoints = 0) => vi.stubGlobal("navigator", { userAgent, maxTouchPoints });

it("asks an iPhone or iPad for no file type: it greys out the ones it does not know", () => {
  on("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1", 5);
  expect(acceptFiles(".elf,.bin")).toBeUndefined();
  on("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15", 5);
  expect(acceptFiles(".pkg")).toBeUndefined();
  on("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36");
  expect(acceptFiles(".elf,.bin")).toBe(".elf,.bin");
});
