import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", async (orig) => ({
  ...(await orig<typeof import("../../state/lang")>()),
  useTr: () => (key: string, _vars?: unknown, fallback?: string) => fallback ?? key,
}));

const { FolderRebindView } = await import("./FolderRebindSettings");

const view = (over: Partial<Parameters<typeof FolderRebindView>[0]> = {}) =>
  renderToStaticMarkup(
    <FolderRebindView up state={{ supported: true, enabled: true, mounter: "" }} busy={false} error={null} onChange={() => {}} {...over} />,
  );

describe("Settings → This PS5 → Folder games (#1184)", () => {
  it("shows the helper's setting, on by default", () => {
    const on = view();
    expect(on).toContain("Mount registered folder games again after a restart");
    expect(on).toContain('aria-checked="true"');
    expect(on).not.toContain("A mount payload runs");
    expect(view({ state: { supported: true, enabled: false, mounter: "" } })).toContain('aria-checked="false"');
  });

  it("says when a mount payload has the folder games", () => {
    expect(view({ state: { supported: true, enabled: true, mounter: "kraken" } })).toContain(
      "A mount payload runs on this PS5 now",
    );
    // Off: the helper does nothing anyway, so no note.
    expect(view({ state: { supported: true, enabled: false, mounter: "kraken" } })).not.toContain(
      "A mount payload runs",
    );
  });

  it("asks to connect or update the helper instead of offering a switch that does nothing", () => {
    const offline = view({ up: false, state: null });
    expect(offline).toContain("Connect to this PS5");
    expect(offline).toContain('disabled=""');
    const old = view({ state: { supported: false } });
    expect(old).toContain("Update the helper on this PS5");
    expect(old).toContain('disabled=""');
  });
});
