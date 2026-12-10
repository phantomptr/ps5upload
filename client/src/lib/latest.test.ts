import { describe, expect, it } from "vitest";

import { createLatest, settleLatest } from "./latest";

describe("createLatest", () => {
  it("only the newest request is current, so an older answer arriving late is dropped", () => {
    const latest = createLatest();
    const a = latest.begin();
    const b = latest.begin();
    expect(latest.isCurrent(a)).toBe(false);
    expect(latest.isCurrent(b)).toBe(true);
  });

  it("can be invalidated outright", () => {
    const latest = createLatest();
    const a = latest.begin();
    latest.invalidate();
    expect(latest.isCurrent(a)).toBe(false);
  });
});

describe("settleLatest", () => {
  /** A request answered when the test says so. */
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("drops the next page of one folder answered after another folder was opened", async () => {
    const latest = createLatest();
    const morePageOfA = deferred<string[]>();
    const folderB = deferred<string[]>();
    const a = settleLatest(latest, () => morePageOfA.promise);
    const b = settleLatest(latest, () => folderB.promise);
    folderB.resolve(["b.pkg"]);
    expect(await b).toEqual({ ok: true, value: ["b.pkg"] });
    // The later answer is the older request's: it must lose.
    morePageOfA.resolve(["a2.pkg"]);
    expect(await a).toBe("stale");
  });

  it("drops an older request's failure too, and one answered after an invalidate", async () => {
    const latest = createLatest();
    const old = deferred<string[]>();
    const a = settleLatest(latest, () => old.promise);
    const b = settleLatest(latest, async () => ["b.pkg"]);
    old.reject(new Error("timed out"));
    expect(await a).toBe("stale");
    expect(await b).toEqual({ ok: true, value: ["b.pkg"] });

    const closed = deferred<string[]>();
    const c = settleLatest(latest, () => closed.promise);
    latest.invalidate();
    closed.resolve(["c.pkg"]);
    expect(await c).toBe("stale");
  });

  it("gives the newest request's error", async () => {
    const latest = createLatest();
    const err = new Error("no such folder");
    expect(await settleLatest(latest, () => Promise.reject(err))).toEqual({ ok: false, error: err });
  });
});
