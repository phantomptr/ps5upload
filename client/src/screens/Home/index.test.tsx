import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr:
    () =>
    (key: string, vars?: Record<string, string | number> | string, fallback?: string) =>
      typeof vars === "string" ? vars : (fallback ?? key),
}));
vi.mock("./ServersCard", () => ({ ServersCard: () => <div data-servers-card /> }));
vi.mock("./HealthCard", () => ({ HealthCard: () => null }));
vi.mock("../Connection/PowerControl", () => ({ default: () => null }));
vi.mock("../../state/sensors", () => ({
  useSensors: () => ({ sample: null, history: [] }),
  useTempsView: () => ({ temps: null, readAt: null, note: "reading", error: null }),
}));

import HomeScreen from "./index";
import { useConnectionStore } from "../../state/connection";

const html = () =>
  renderToStaticMarkup(
    <MemoryRouter>
      <HomeScreen />
    </MemoryRouter>,
  );

describe("Home", () => {
  it("says Send Payload can't run while the console is in rest mode, not Ready (#681)", () => {
    // A server render reads the store's initial state.
    const init = useConnectionStore.getInitialState();
    const was = { ...init };
    Object.assign(init, { host: "192.168.1.100", engineStatus: "up", payloadStatus: "down", power: "rest" });
    expect(html()).not.toContain("/payloads?tab=send");
    // Awake with the helper down: a payload is how it gets running again.
    Object.assign(init, { power: "unknown" });
    expect(html()).toContain("/payloads?tab=send");
    Object.assign(init, was);
  });

  it("the console panel and the badge name the console's own state, not first-time setup", () => {
    const init = useConnectionStore.getInitialState();
    const was = { ...init };
    const at = (patch: object) => {
      Object.assign(init, was, { host: "192.168.1.100", engineStatus: "up" }, patch);
      return html();
    };
    const badge = (out: string) => /data-testid="home-connection-badge">(.*?)<\/span><\/span>|home-connection-badge.{0,400}/.exec(out)?.[0] ?? "";
    const rest = at({ payloadStatus: "down", power: "rest" });
    expect(rest).toContain("Your PS5 is in rest mode");
    expect(rest).not.toContain("get started");
    const pairing = at({ payloadStatus: "up", session: "needs_pairing" });
    expect(pairing).not.toContain("Your PS5 is ready");
    expect(badge(pairing)).toContain("Needs pairing");
    expect(pairing).toContain("console-next-pair");
    expect(badge(at({ payloadStatus: "unknown" }))).toContain("Checking…");
    const away = at({ payloadStatus: "down", power: "unreachable" });
    expect(away).toContain("Your PS5 isn&#x27;t answering");
    expect(badge(away)).toContain("Not answering");
    // The rows say it in words too, never "up", "down" or "unknown".
    expect(away).toContain(">Running<");
    expect(away).not.toMatch(/>(up|down|unknown)</);
    expect(at({ payloadStatus: "up", session: "connected", payloadVersion: "14.0.0" })).toContain("Your PS5 is ready");
    Object.assign(init, was);
  });

  it("shows the servers card exactly once, outside the empty-state boxes", () => {
    // With no activity and no notifications, both cards show their empty state; the
    // servers card used to ride inside that box and so appeared twice.
    const out = html();
    expect(out.match(/data-servers-card/g)?.length).toBe(1);
  });

  it("has no separate 'Connect a server' tile next to the servers card", () => {
    expect(html()).not.toContain("Connect a server");
  });

  it("links recent activity to /tasks, not the /activity redirect", () => {
    const out = html();
    expect(out).toContain('href="/tasks"');
    expect(out).not.toContain('href="/activity"');
  });
});
