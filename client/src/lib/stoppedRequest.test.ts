import { expect, it } from "vitest";

import { isStoppedRequest } from "./stoppedRequest";

it("tells a request stopped on purpose from a failure (#1460)", () => {
  const c = new AbortController();
  c.abort();
  expect(isStoppedRequest(c.signal.reason)).toBe(true);
  for (const other of [new TypeError("Failed to fetch"), "AbortError", null, undefined, {}]) {
    expect(isStoppedRequest(other)).toBe(false);
  }
});
