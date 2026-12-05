import { describe, expect, it } from "vitest";

import { captureDownloadFigures, captureDownloadKey, capturePreviewKey } from "./CaptureDownloadProgress";

// English fallbacks with the params filled in, as the app's tr does with no translation.
const tr = ((_k: string, p: Record<string, string | number> | undefined, fb: string) =>
  fb.replace(/\{(\w+)\}/g, (_m, n: string) => String(p?.[n] ?? `{${n}}`))) as never;

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

describe("captureDownloadFigures (#1062)", () => {
  it("shows bytes, share, speed and time left when all are known", () => {
    const r = captureDownloadFigures(
      { sent: 4 * GiB, total: 16 * GiB },
      { rate: { bytesPerSec: 80 * MiB }, eta: 150 },
      tr,
    );
    expect(r.pct).toBe(25);
    expect(r.figures[0]).toMatch(/^4.* of 16.*$/);
    expect(r.figures[1]).toBe("25%");
    expect(r.figures[2]).toMatch(/^80.*\/s$/);
    expect(r.figures[3]).toMatch(/left$/);
    expect(r.figures).toHaveLength(4);
  });

  it("invents nothing before the engine knows the size", () => {
    const r = captureDownloadFigures({ sent: 0, total: 0 }, undefined, tr);
    expect(r.pct).toBeNull();
    expect(r.figures).toEqual(["Getting ready…"]);
  });

  it("shows no speed or time left until the task has measured them", () => {
    const r = captureDownloadFigures(
      { sent: 1 * MiB, total: 10 * MiB },
      { rate: undefined, eta: undefined },
      tr,
    );
    expect(r.figures).toHaveLength(2);
  });

  it("says stalled instead of a speed, and no time left, when bytes stopped moving", () => {
    const r = captureDownloadFigures(
      { sent: 1 * MiB, total: 10 * MiB },
      { rate: { bytesPerSec: 0, stalled: true }, eta: undefined },
      tr,
    );
    expect(r.figures[r.figures.length - 1]).toBe("Stalled");
    expect(r.figures).toHaveLength(3);
  });

  it("keys a download and a preview of the same clip apart, per console", () => {
    const p = "/user/av_contents/video/x.webm";
    expect(captureDownloadKey("192.168.1.2", p)).not.toBe(capturePreviewKey("192.168.1.2", p));
    expect(captureDownloadKey("192.168.1.2", p)).not.toBe(captureDownloadKey("192.168.1.3", p));
  });
});
