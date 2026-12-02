import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import en from "../../i18n/locales/en";
import { InstallLocationNote } from "./InstallLocationNote";

describe("InstallLocationNote (#1065)", () => {
  it("says installs go to the PS5's Installation location, closed by default", () => {
    const html = renderToStaticMarkup(<InstallLocationNote />);
    expect(html).toContain("Installation location (Settings › Storage)");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("queue-install-location-how");
  });

  it("opens to the menu path, both game types, and the folder-game destination", () => {
    const html = renderToStaticMarkup(<InstallLocationNote defaultOpen />);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Settings › Storage › Installation location");
    expect(html).toContain("PS5 games and apps");
    expect(html).toContain("PS4 games and apps");
    expect(html).toContain("Destination");
  });

  it("has its English text in the source language file", () => {
    const strings = en as Record<string, string>;
    expect(strings.queue_install_location).toBeTruthy();
    expect(strings.queue_install_location_how).toContain("PS4 games and apps");
  });
});
