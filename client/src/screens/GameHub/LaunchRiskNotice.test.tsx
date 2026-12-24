import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { CollectionLocation } from "../../api/collection";
import { LaunchRiskNotice } from "./LaunchRiskNotice";

const copy = (name: string, risk?: string): CollectionLocation => ({
  root: "/games",
  container: "",
  name,
  type: "pkg",
  path: `PS4/${name}`,
  absolute_path: `/games/PS4/${name}`,
  size_bytes: 1,
  added_ts: 0,
  pkg: { platform: "PS4", kind: "base", launch_risk: risk },
});

const RISK = "dlcldr.prx is a build that crashes the PS5";
const html = (copies: CollectionLocation[]) => renderToStaticMarkup(<LaunchRiskNotice copies={copies} />);

describe("LaunchRiskNotice", () => {
  it("warns about a game whose only copies may crash the console", () => {
    const out = html([copy("game.pkg", RISK)]);
    expect(out).toContain("This game may crash the PS5");
    expect(out).toContain("game.pkg");
  });

  it("names only the copies that crash the console when others don't", () => {
    const out = html([copy("repack.pkg", RISK), copy("base.pkg")]);
    expect(out).toContain("Some copies may crash the PS5");
    expect(out).toContain("repack.pkg");
    expect(out).not.toContain("base.pkg");
  });

  it("renders nothing when no copy is known to crash the console", () => {
    expect(html([copy("base.pkg"), copy("update.pkg")])).toBe("");
  });
});
