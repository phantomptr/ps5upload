import { describe, expect, it } from "vitest";
import { latestOnly } from "./latest";

describe("latestOnly", () => {
  it("shows answers that come back in order", () => {
    const o = latestOnly();
    const a = o.start();
    const b = o.start();
    expect(o.take(a)).toBe(true);
    expect(o.take(b)).toBe(true);
  });

  it("drops an older request's answer that comes after a newer one's", () => {
    const o = latestOnly();
    const poll = o.start(); // on its way when the button is pressed
    const afterCancel = o.start();
    expect(o.take(afterCancel)).toBe(true);
    expect(o.take(poll)).toBe(false);
    // and the next read is shown again
    expect(o.take(o.start())).toBe(true);
  });

  it("keeps each user's order apart", () => {
    const a = latestOnly();
    const b = latestOnly();
    const a1 = a.start();
    a.start();
    expect(b.take(b.start())).toBe(true);
    expect(a.take(a1)).toBe(true);
  });
});
