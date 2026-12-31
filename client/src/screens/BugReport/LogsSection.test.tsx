import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () => (key: string, vars?: Record<string, string | number>, fallback?: string) => {
    let out = fallback ?? key;
    for (const [k, v] of Object.entries(vars ?? {})) out = out.replace(`{${k}}`, String(v));
    return out;
  },
}));

import en from "../../i18n/locales/en";
import { defaultDraft } from "./draft";
import LogsSection from "./LogsSection";

// The page says what a report holds before it is made. #1435: it now also holds the controllers
// and the other devices this one shows, so the page says that too.
describe("LogsSection: what the report holds", () => {
  const html = renderToStaticMarkup(<LogsSection draft={defaultDraft("14.0.21", "Android")} update={() => {}} />);

  it("says the report lists the controllers and other devices, and never their serial numbers", () => {
    const hint = (en as Record<string, string>).br_logs_hint_devices;
    expect(hint).toContain("controllers and other devices");
    expect(hint).toContain("never their serial numbers");
    expect(html).toContain(hint);
  });

  it("says it in the paragraph that lists what goes in, after the logs", () => {
    const logs = html.indexOf("recorded in that time goes in");
    const devices = html.indexOf("The report also lists the controllers");
    expect(logs).toBeGreaterThan(-1);
    expect(devices).toBeGreaterThan(logs);
    // The same paragraph: none ends between the two sentences.
    expect(html.slice(logs, devices)).not.toContain("</p>");
  });
});
