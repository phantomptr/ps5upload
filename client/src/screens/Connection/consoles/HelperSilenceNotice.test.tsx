import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { HelperSilenceNoticeView } from "./HelperSilenceNotice";
import type { SilenceView } from "../../../state/helperSilence";

const silence = (patch: Partial<SilenceView> = {}): SilenceView => ({
  silence: { at_unix_ms: 1, helper_from: "13.0.6", helper_to: "13.0.7", sent_by: "automatic", seconds_after_send: 5 },
  answeredSince: false,
  held: true,
  ...patch,
});

const html = (view: SilenceView | null) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <HelperSilenceNoticeView view={view} onDismiss={() => {}} />
    </MemoryRouter>,
  );

describe("the Connection screen's notice after the PS5 went silent (#1006, #1016)", () => {
  it("says what happened and what to do, links the bug report and can be dismissed", () => {
    const out = html(silence());
    expect(out).toContain("The PS5 stopped answering right after the helper was sent");
    expect(out).toContain("Restart the PS5, run the jailbreak, then send the helper again. If it happens again, send a bug report.");
    expect(out).toContain('href="/bug-report"');
    expect(out).toContain("Send a bug report");
    expect(out).toContain('data-testid="helper-silence-dismiss"');
    expect(out).toContain("doesn&#x27;t send it to this PS5 by itself");
  });

  it("does not mention the hold once it has ended", () => {
    expect(html(silence({ held: false }))).not.toContain('data-testid="helper-silence-held"');
  });

  it("is nothing when there is nothing to say", () => {
    expect(html(null)).toBe("");
  });
});
