import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () => (key: string, vars?: Record<string, string | number>, fallback?: string) => {
    let out = fallback ?? key;
    for (const [k, v] of Object.entries(vars ?? {})) out = out.replace(`{${k}}`, String(v));
    return out;
  },
}));
vi.mock("../../state/roster", () => ({
  useRosterStore: (sel: (s: { profiles: unknown[] }) => unknown) => sel({ profiles: [] }),
}));

import type { ReportForm } from "../../lib/reportOutputs";
import { MISSING_FIELD_ID, defaultDraft } from "./draft";
import WhatSection from "./WhatSection";

const html = (form: ReportForm, missing: "description" | "doing_other" | null) =>
  renderToStaticMarkup(<WhatSection form={form} updateForm={() => {}} missing={missing} />);

// #1036: on a phone Create report stayed grey and nothing said which field it was waiting for.
describe("WhatSection: the field Create report is waiting for", () => {
  const form = defaultDraft("13.0.16", "Android").form;

  it("marks What went wrong? as required before anything is pressed", () => {
    const out = html(form, null);
    expect(out).toContain(`id="${MISSING_FIELD_ID.description}"`);
    expect(out).toContain("Required");
    expect(out).not.toContain('aria-invalid="true"');
  });

  it("says what the description needs once Create report was pressed without it", () => {
    const out = html(form, "description");
    expect(out).toContain("at least 8 letters");
    expect(out).toContain('aria-invalid="true"');
  });

  it("points at the Other box when that is what is missing", () => {
    const out = html({ ...form, doing: "other", whatHappened: "The app froze." }, "doing_other");
    expect(out).toContain(`id="${MISSING_FIELD_ID.doing_other}"`);
    expect(out).toContain("Say what you were doing.");
  });
});
