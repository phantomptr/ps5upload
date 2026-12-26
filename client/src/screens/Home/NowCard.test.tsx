import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr:
    () =>
    (key: string, vars?: Record<string, string | number> | string, fallback?: string) =>
      typeof vars === "string" ? vars : (fallback ?? key),
}));
vi.mock("../../components/useWorkGame", () => ({ useWorkGame: () => null }));

const row = (n: number, consoleId: string, pct: number | null) => ({
  id: `t${n}`,
  pct,
  staleMin: null,
  task: { id: `t${n}`, kind: "upload", label: `Game ${n}`, consoleId, payload: {}, status: "running" },
});
let running: ReturnType<typeof row>[] = [];
let queued: unknown[] = [];
vi.mock("../../layout/ActivityBar", () => ({
  useActivitySummary: () => ({ summary: { primary: running[0] ?? null, running, queued }, now: 0 }),
}));
vi.mock("../../layout/ActivitySummary", () => ({ rowFigures: () => ["40 MB/s"] }));

import { NowCard } from "./NowCard";

const html = () =>
  renderToStaticMarkup(
    <MemoryRouter>
      <NowCard />
    </MemoryRouter>,
  );
const lines = (out: string) => out.split('data-testid="home-now-line"').length - 1;

afterEach(() => {
  running = [];
  queued = [];
});

describe("what runs now, on Home", () => {
  it("is not there when nothing runs", () => expect(html()).toBe(""));

  it("one job has no lines under it", () => {
    running = [row(1, "192.168.1.10", 12)];
    expect(lines(html())).toBe(0);
  });

  it("each other job has its own line with its progress, whichever PS5 it is on (#1368)", () => {
    running = [row(1, "192.168.1.10", 12), row(2, "192.168.1.11", 63.9), row(3, "192.168.1.12", null)];
    const out = html();
    expect(lines(out)).toBe(2);
    expect(out).toContain("Game 2");
    expect(out).toContain("63%");
    expect(out).toContain("width:63.9%");
    // No percentage known: no bar that would say something.
    expect(out.split("Game 3")[1].split("</li>")[0]).not.toContain("width:");
    expect(out).not.toContain("more");
  });

  it("the panel has what is more than four, and what waits", () => {
    running = Array.from({ length: 7 }, (_, i) => row(i + 1, "192.168.1.10", 10));
    queued = [{}, {}];
    const out = html();
    expect(lines(out)).toBe(4);
    expect(out).toContain("2 more · 2 waiting");
  });
});
