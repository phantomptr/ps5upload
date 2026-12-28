import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CodeCheatsSwitch } from "./CodeCheatsSwitch";

const html = (code_cheats?: boolean) =>
  renderToStaticMarkup(<CodeCheatsSwitch status={{ code_cheats }} busy={false} onChange={() => {}} />);

describe("CodeCheatsSwitch (#1389)", () => {
  it("is not there before firmware 14 or with a helper that hasn't got the setting", () => {
    expect(html(undefined)).toBe("");
  });

  it("shows how the PS5 has it, and what it does", () => {
    expect(html(false)).toContain('aria-checked="false"');
    expect(html(true)).toContain('aria-checked="true"');
    expect(html(false)).toContain("the PS5 crashes when such a cheat is switched on");
  });
});
