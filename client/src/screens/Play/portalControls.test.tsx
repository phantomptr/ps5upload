import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useTouchFirst } from "./TouchControls";
import type { RpPrefs } from "../../state/remotePlay";

const PORTAL =
  "Mozilla/5.0 (Linux; Android 13; Bengal for arm64 Build/7.3.0-20261002.r1-rel; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.5414.123 Safari/537.36";
const PHONE = PORTAL.replace("Bengal for arm64 Build/7.3.0-20261002.r1-rel", "Pixel 9 Build/BP2A.250605.031");

/** Whether the on-screen controller shows on a touch screen with no controller reported yet. */
function shows(userAgent: string, mode: RpPrefs["touchControls"]): boolean {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
  vi.stubGlobal("navigator", { userAgent, getGamepads: () => [] });
  const Probe = () => <i>{String(useTouchFirst(mode))}</i>;
  return renderToStaticMarkup(<Probe />) === "<i>true</i>";
}

describe("the on-screen controller on a PlayStation Portal (#1358)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stays away by itself there, and still comes on other touch screens", () => {
    expect(shows(PORTAL, "auto")).toBe(false);
    expect(shows(PHONE, "auto")).toBe(true);
  });

  it("can still be switched on, and off", () => {
    expect(shows(PORTAL, "on")).toBe(true);
    expect(shows(PORTAL, "off")).toBe(false);
  });
});
