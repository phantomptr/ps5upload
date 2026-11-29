import { describe, expect, it } from "vitest";

import { batchStep, batchSummary, runScreenshotBatch } from "./screenshotBatch";

const DIR = "/user/av_contents/photo/NPXS/2026";

/** Deps that record what was asked, failing where told to. */
function deps(fail: { download?: string[]; convert?: string[] } = {}) {
  const calls: string[] = [];
  const errors: string[] = [];
  return {
    calls,
    errors,
    download: async (path: string) => {
      calls.push(`download ${path}`);
      if (fail.download?.includes(path)) throw new Error("connection lost");
    },
    convert: async (local: string, png: string) => {
      calls.push(`convert ${local} -> ${png}`);
      if (fail.convert?.includes(local)) throw new Error("not a JPEG XR file");
    },
    onError: (path: string, stage: string) => {
      errors.push(`${stage} ${path}`);
    },
  };
}

describe("batchStep", () => {
  it("converts a JPEG XR capture to a PNG of the same name, when asked", () => {
    expect(batchStep(`${DIR}/a.jxr`, "/out", true)).toEqual({
      path: `${DIR}/a.jxr`,
      local: "/out/a.jxr",
      png: "/out/a.png",
    });
    // The doubled thumbnail suffix gives the same PNG name as the single Convert button.
    expect(batchStep(`${DIR}/a.jxr.jxr`, "C:\\shots\\", true).png).toBe("C:\\shots/a.png");
  });

  it("leaves a file as it is when converting was not asked for", () => {
    expect(batchStep(`${DIR}/a.jxr`, "/out", false).png).toBeNull();
  });

  it("never converts what is not JPEG XR", () => {
    for (const name of ["a.jpg", "a.JPEG", "a.png", "clip.mp4", "clip.webm"]) {
      expect(batchStep(`${DIR}/${name}`, "/out", true).png).toBeNull();
    }
  });
});

describe("runScreenshotBatch", () => {
  it("only downloaded before: the raw .jxr files and no PNG (#1008)", async () => {
    const d = deps();
    const r = await runScreenshotBatch([`${DIR}/a.jxr`, `${DIR}/b.jxr`], "/out", false, d);
    expect(d.calls).toEqual([`download ${DIR}/a.jxr`, `download ${DIR}/b.jxr`]);
    expect(r).toEqual({ downloaded: 2, converted: 0, failed: [] });
  });

  it("converts each downloaded JPEG XR capture and leaves the others as they are", async () => {
    const d = deps();
    const r = await runScreenshotBatch(
      new Set([`${DIR}/a.jxr`, `${DIR}/b.jpg`, `${DIR}/c.jxr`]),
      "/out",
      true,
      d,
    );
    expect(d.calls).toEqual([
      `download ${DIR}/a.jxr`,
      "convert /out/a.jxr -> /out/a.png",
      `download ${DIR}/b.jpg`,
      `download ${DIR}/c.jxr`,
      "convert /out/c.jxr -> /out/c.png",
    ]);
    expect(r).toEqual({ downloaded: 3, converted: 2, failed: [] });
  });

  it("goes on past a failed download and a failed conversion, and names both", async () => {
    const d = deps({ download: [`${DIR}/a.jxr`], convert: ["/out/b.jxr"] });
    const r = await runScreenshotBatch(
      [`${DIR}/a.jxr`, `${DIR}/b.jxr`, `${DIR}/c.jxr`],
      "/out",
      true,
      d,
    );
    // a: never converted (it did not arrive). b: arrived, conversion failed. c: both.
    expect(d.calls).toEqual([
      `download ${DIR}/a.jxr`,
      `download ${DIR}/b.jxr`,
      "convert /out/b.jxr -> /out/b.png",
      `download ${DIR}/c.jxr`,
      "convert /out/c.jxr -> /out/c.png",
    ]);
    expect(r).toEqual({ downloaded: 2, converted: 1, failed: [`${DIR}/a.jxr`, `${DIR}/b.jxr`] });
    expect(d.errors).toEqual([`download ${DIR}/a.jxr`, `convert ${DIR}/b.jxr`]);
  });

  it("does nothing for an empty selection", async () => {
    const d = deps();
    expect(await runScreenshotBatch([], "/out", true, d)).toEqual({ downloaded: 0, converted: 0, failed: [] });
    expect(d.calls).toEqual([]);
  });
});

describe("batchSummary", () => {
  it("says what happened", () => {
    expect(batchSummary({ downloaded: 3, converted: 0, failed: [] }, false)).toEqual({
      key: "done",
      ok: 3,
      converted: 0,
      failed: 0,
    });
    expect(batchSummary({ downloaded: 3, converted: 2, failed: [] }, true).key).toBe("done_converted");
    expect(batchSummary({ downloaded: 2, converted: 1, failed: ["a", "b"] }, true)).toEqual({
      key: "partial_converted",
      ok: 2,
      converted: 1,
      failed: 2,
    });
    expect(batchSummary({ downloaded: 2, converted: 0, failed: ["a"] }, false).key).toBe("partial");
  });

  it("does not speak of converting when nothing selected was JPEG XR", () => {
    expect(batchSummary({ downloaded: 2, converted: 0, failed: [] }, true).key).toBe("done");
  });

  it("says 0 converted when every conversion failed", () => {
    expect(batchSummary({ downloaded: 2, converted: 0, failed: ["a", "b"] }, true).key).toBe("partial_converted");
  });
});
