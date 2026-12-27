import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { PlayTimeEdit, typedSeconds } from "./PlayTimeEdit";

const html = (shownSecs: number, ps5Secs: number) =>
  renderToStaticMarkup(
    <PlayTimeEdit host="192.0.2.1" titleId="PPSA00001" shownSecs={shownSecs} ps5Secs={ps5Secs} onClose={() => {}} />,
  );

describe("PlayTimeEdit", () => {
  it("reads hours and minutes, and nothing that is not a play time", () => {
    expect(typedSeconds("250", "30")).toBe(901_800);
    expect([typedSeconds("", "5"), typedSeconds(" 2 ", ""), typedSeconds("0", "0")]).toEqual([300, 7200, 0]);
    expect(typedSeconds("100000", "0")).toBe(360_000_000);
    for (const [h, m] of [["", ""], ["1", "60"], ["-1", "0"], ["1.5", "0"], ["1e3", "0"], ["100000", "1"]])
      expect(typedSeconds(h, m), `${h}:${m}`).toBeNull();
  });

  it("starts from what is shown, says the PS5 is not changed, and offers its number back", () => {
    const out = html(101 * 3600 + 120, 3600);
    expect(out).toContain('value="101"');
    expect(out).toContain('value="2"');
    expect(out).toContain("not the number on the PS5");
    expect(out).toContain("Use what the PS5 says (1h 0m)");
    expect(html(3600, 3600)).not.toContain("Use what the PS5 says");
  });
});
