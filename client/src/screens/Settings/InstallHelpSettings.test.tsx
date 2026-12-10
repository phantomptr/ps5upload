import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", async (orig) => ({
  ...(await orig<typeof import("../../state/lang")>()),
  useTr: () => (key: string, _vars?: unknown, fallback?: string) => fallback ?? key,
}));
vi.mock("../../state/engine", async (orig) => ({
  ...(await orig<typeof import("../../state/engine")>()),
  getEngineUrl: () => "http://engine",
}));

const { InstallHelpView } = await import("./InstallHelpSettings");
const { installHelpGet, installHelpSet } = await import("../../api/installHelp");

type State = Parameters<typeof InstallHelpView>[0]["state"];
const on = (over: object = {}): State => ({ on: true, state: "ok", shares: 1, sharesTotal: 3, ...over });
const view = (state: State) => renderToStaticMarkup(<InstallHelpView state={state} busy={false} error={null} onChange={() => {}} />);

afterEach(() => vi.unstubAllGlobals());

describe("Settings → This PS5 → Install for the PS5 page (#1170)", () => {
  it("is off until turned on, and can't be changed before it is known", () => {
    expect(view(null)).toContain('disabled=""');
    const off = view({ on: false, state: "", shares: 0, sharesTotal: 0 });
    expect(off).toContain("Install for the PS5 page");
    expect(off).toContain("must stay on and have the same server saved");
    expect(off).toContain('aria-checked="false"');
    expect(off).not.toContain('disabled=""');
  });

  it("says what stands in its way", () => {
    expect(view(on())).toContain("1 of the PS5&#x27;s 3 network servers");
    expect(view(on({ shares: 0 }))).toContain("None of the PS5");
    expect(view(on({ state: "unsupported" }))).toContain("Update the helper");
    expect(view(on({ state: "unreachable" }))).toContain("answering");
    expect(view(on({ state: "" }))).not.toContain("None of the PS5");
  });

  it("reads and sets it on the engine", async () => {
    const fetcher = vi
      .fn()
      .mockImplementation(async () => new Response(JSON.stringify({ on: true, state: "ok", shares: 2, shares_total: 2 })));
    vi.stubGlobal("fetch", fetcher);
    expect(await installHelpGet("10.0.0.2")).toEqual({ on: true, state: "ok", shares: 2, sharesTotal: 2 });
    expect(fetcher.mock.calls[0][0]).toBe("http://engine/api/ps5/install-help?addr=10.0.0.2");
    await installHelpSet("10.0.0.2", true);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ addr: "10.0.0.2", on: true });
    fetcher.mockImplementation(async () => new Response(JSON.stringify({ error: "no room" }), { status: 500 }));
    await expect(installHelpSet("10.0.0.2", true)).rejects.toThrow("no room");
  });
});
