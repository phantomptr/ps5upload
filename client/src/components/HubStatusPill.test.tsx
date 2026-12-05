import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { HubStatusPillView } from "./HubStatusPill";
import type { HubStatusView } from "../lib/room/hubStatus";

const html = (v: Partial<HubStatusView>) =>
  renderToStaticMarkup(
    <HubStatusPillView view={{ state: "checking", ms: null, cause: null, detail: null, checkedAt: null, ...v }} busy={false} onRetry={() => {}} />,
  );

describe("the rooms server pill", () => {
  it("shows each state small, warning only when it is down or too old", () => {
    const checking = html({});
    expect(checking).toContain('data-state="checking"');
    expect(checking).toContain("Rooms server: checking…");
    expect(checking).not.toContain("color-warn");

    const online = html({ state: "online", ms: 42 });
    expect(online).toContain("Rooms server: online · 42 ms");
    expect(online).not.toContain("color-warn");

    const down = html({ state: "unreachable", cause: "server" });
    expect(down).toContain("Rooms server unreachable");
    expect(down).toContain("color-warn");

    const old = html({ state: "update" });
    expect(old).toContain("Update PS5Upload to use internet rooms");
    expect(old).toContain("color-warn");
  });

  it("is a button that opens the details (closed at first: no banner)", () => {
    const h = html({ state: "unreachable" });
    expect(h).toContain('aria-expanded="false"');
    expect(h).not.toContain('data-testid="hub-status-details"');
  });
});
