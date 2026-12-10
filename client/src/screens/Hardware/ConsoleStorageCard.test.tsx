import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));

import { ConsoleStorageCard } from "./index";

describe("the Console Storage card (#944)", () => {
  const out = renderToStaticMarkup(
    <ConsoleStorageCard
      storage={{
        total_bytes: 2005599387648,
        free_bytes: 182746480640,
        used_bytes: 1822852907008,
        reserved_bytes: 307929022464,
        user_total_bytes: 1995416338432,
        user_free_bytes: 175467462656,
        user_reserved_bytes: 307929022464,
        system_data_total_bytes: 8572829696,
        system_data_free_bytes: 7136804864,
        system_ex_total_bytes: 1610219520,
        system_ex_free_bytes: 142213120,
      }}
    />,
  );

  it("shows GiB like the rest of the app, and the free space Volumes shows", () => {
    expect(out).toContain("1.81 TiB");
    expect(out).toContain("163 GiB");
    expect(out).not.toMatch(/\d (GB|TB)\b/);
    // Not the three partitions' 170 GiB.
    expect(out).not.toContain("170 GiB");
  });

  it("names what is held back and says it is not free space", () => {
    expect(out).toContain("Held back by the PS5");
    expect(out).toContain("287 GiB");
    expect(out).toContain("Counted in Used. Not free space.");
  });

  it("does not claim to match the PS5's Storage screen, and says it can show less", () => {
    expect(out).toContain("As the drive&#x27;s filesystem counts it.");
    expect(out).toContain("can show less free space");
    // The note sits outside the list of figures.
    expect(out).toMatch(/<\/dl><p[^>]*data-testid="hw-storage-note"/);
  });

  it("has no M.2 block without an M.2", () => {
    expect(out).not.toContain("hw-storage-m2");
    expect(out).not.toContain("M.2");
  });
});

describe("the Console Storage card with an M.2 SSD", () => {
  const out = renderToStaticMarkup(
    <ConsoleStorageCard
      storage={{
        total_bytes: 0,
        free_bytes: 0,
        used_bytes: 0,
        reserved_bytes: 0,
        user_total_bytes: 673865203712,
        user_free_bytes: 31896174592,
        user_reserved_bytes: 30651973632,
        system_data_total_bytes: 0,
        system_data_free_bytes: 0,
        system_ex_total_bytes: 0,
        system_ex_free_bytes: 0,
      }}
      m2={{
        mountPoint: "/mnt/ext1",
        fsType: "",
        name: "",
        totalBytes: 2000398934016,
        freeBytes: 657129996288,
        usedFraction: 0.6715,
        usedPct: 67,
      }}
    />,
  );

  it("adds the M.2 under the internal figures, before the note", () => {
    expect(out).toMatch(/<\/dl><div[^>]*data-testid="hw-storage-m2"/);
    expect(out).toContain("M.2 SSD");
    expect(out).toContain("1.82 TiB");
    expect(out).toContain("/mnt/ext1");
    expect(out).toContain("612 GiB free of 1.82 TiB");
    expect(out).toContain("67% used");
    expect(out.indexOf("hw-storage-m2")).toBeLessThan(
      out.indexOf("hw-storage-note"),
    );
    // The internal figures stay as they were.
    expect(out).toContain("628 GiB");
    expect(out).toContain("29.7 GiB");
  });
});
