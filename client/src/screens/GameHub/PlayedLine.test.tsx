import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PlayedLine } from "./PlayedLine";

const html = (p: Partial<Parameters<typeof PlayedLine>[0]>) =>
  renderToStaticMarkup(<PlayedLine seconds={undefined} lastSeenMs={undefined} kept={undefined} {...p} />);
const kept = (secs: number, total = secs, chosen = false) => ({ secs, total, chosen });

describe("PlayedLine", () => {
  it("says the total and when it was last played", () => {
    const out = html({ seconds: 2 * 3600 + 300, lastSeenMs: Date.UTC(2026, 9, 3, 12) });
    expect(out).toContain("Played 2h 5m");
    expect(out).toContain("Last played");
  });

  it("shows the kept total, which has play the helper missed", () => {
    expect(html({ kept: kept(3600) })).toContain("Played 1h 0m");
    const out = html({ seconds: 3600, kept: kept(7200) });
    expect(out).toContain("Played 2h 0m");
    expect(out).not.toContain("by the console");
  });

  it("adds the PS5's own count when hours from before are in the total, or it was set", () => {
    expect(html({ kept: kept(3600, 101 * 3600) })).toContain("Played 101h 0m · 1h 0m by the console");
    expect(html({ seconds: 9000, kept: kept(7200, 3600, true) })).toContain("Played 1h 0m · 2h 0m by the console");
    expect(html({ kept: kept(3620, 3600, true) })).not.toContain("by the console");
    // Installed again and not played yet: no number to put beside it.
    expect(html({ kept: kept(0, 3600) })).not.toContain("by the console");
  });

  it("renders nothing for a game with no play on record, unless it can be given one", () => {
    expect(html({ seconds: 0 })).toBe("");
    const out = html({ onEdit: () => {} });
    expect(out).toContain("Play time: —");
    expect(out).toContain('aria-label="Play time: Edit"');
  });
});
