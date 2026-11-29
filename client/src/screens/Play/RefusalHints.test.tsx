import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetRpRefusals, noteConsolePower } from "../../lib/rpRefusals";
import { RefusalHints } from "./RefusalHints";

// Server rendering reads a store's first state, so plain stand-ins that can change.
const h = vi.hoisted(() => ({
  profiles: [] as { id: string; name: string; host: string }[],
  conn: { host: "", runtimeByHost: {} as Record<string, unknown> },
}));
vi.mock("../../state/roster", () => ({
  useRosterStore: Object.assign((sel: (s: unknown) => unknown) => sel({ profiles: h.profiles }), {
    getState: () => ({ profiles: h.profiles, setActive: () => {} }),
  }),
}));
vi.mock("../../state/connection", () => ({
  useConnectionStore: (sel: (s: unknown) => unknown) => sel(h.conn),
}));
vi.mock("../../components/SendHelperButton", () => ({
  SendHelperButton: () => <button data-testid="send-helper" />,
}));

const A = { id: "id-a", name: "Living room", host: "192.168.1.5" };
const B = { id: "id-b", name: "Bedroom", host: "192.168.1.6" };
const hints = () => renderToStaticMarkup(<RefusalHints host={A.host} name={A.name} onRetry={() => {}} />);

afterEach(() => {
  resetRpRefusals();
  h.profiles = [];
  h.conn = { host: "", runtimeByHost: {} };
});

describe("a refused start on the Play screen (#1016)", () => {
  it("says the helper is not running first, with Send helper and then Try again", () => {
    h.profiles = [A];
    h.conn = { host: A.host, runtimeByHost: { [A.host]: { payloadStatus: "down", power: "unknown" } } };
    const html = hints();
    expect(html).toContain("helper is not running on Living room");
    const send = html.indexOf('data-testid="send-helper"');
    const retry = html.indexOf('data-testid="rp-refusal-retry"');
    expect(send).toBeGreaterThan(0);
    expect(retry).toBeGreaterThan(send);
  });

  it("offers Send helper only for the console the app is connected to", () => {
    h.profiles = [A];
    h.conn = { host: B.host, runtimeByHost: { [A.host]: { payloadStatus: "down", power: "unknown" } } };
    expect(hints()).not.toContain('data-testid="send-helper"');
  });

  it("says a console just back may still be starting up, and to restart it fully if it keeps refusing", () => {
    h.profiles = [A];
    noteConsolePower({ [A.host]: { payloadStatus: "down", power: "unreachable" } }, Date.now() - 30_000);
    h.conn = { host: A.host, runtimeByHost: { [A.host]: { payloadStatus: "up", power: "awake" } } };
    const html = hints();
    expect(html).toContain('data-testid="rp-refusal-just-back"');
    expect(html).toContain("restart it fully (not rest mode)");
    expect(html).not.toContain('data-testid="rp-refusal-helper"');
  });

  it("names the console Play is set to and offers the one that answers", () => {
    h.profiles = [A, B];
    h.conn = {
      host: A.host,
      runtimeByHost: {
        [A.host]: { payloadStatus: "down", power: "unreachable" },
        [B.host]: { payloadStatus: "up", power: "awake" },
      },
    };
    const html = hints();
    expect(html).toContain("Play is set to Living room, but Bedroom is the console that answers now.");
    expect(html).toContain("Switch to Bedroom");
  });

  it("adds nothing when none of that is so", () => {
    h.profiles = [A];
    h.conn = { host: A.host, runtimeByHost: { [A.host]: { payloadStatus: "up", power: "awake" } } };
    expect(hints()).toBe("");
  });
});
