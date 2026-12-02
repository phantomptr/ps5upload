import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { Lines, notTriedLine } from "./PathCheck";
import type { TailnetCheck } from "../../api/tailnet";
import { healthProblems } from "../../state/health";
import type { Translator } from "../../state/lang";
import type { HealthReport } from "../../api/ps5";

const tr: Translator = ((_k: string, a?: unknown, b?: string) => (typeof a === "string" ? a : (b ?? ""))) as Translator;
const NOT_CHECKED = "not checked: a helper is being sent or is still starting";

describe("checks held back while a helper is sent or starts (#1006)", () => {
  it("the Connection check says the loader was not checked, not that it gave no answer", () => {
    const html = renderToStaticMarkup(
      <Lines
        tr={tr}
        checks={[
          { port: 9021, open: false, checked: false, error: NOT_CHECKED },
          { port: 9120, open: false, error: "connect refused" },
        ]}
      />,
    );
    expect(html).toContain("not checked while the helper starts");
    expect(html.match(/no answer/g)).toHaveLength(1);
  });

  it("Home's health line does not list a loader that was not checked", () => {
    const report = {
      checks: [{ id: "loader_port", status: "skip", title: "PS5 payload loader (port 9021)", detail: "Not checked" }],
    } as unknown as HealthReport;
    expect(healthProblems(report)).toEqual([]);
  });
});

describe("the Connection check says why Tailscale was not tried (#1055)", () => {
  const base: TailnetCheck = {
    home: [{ port: 9120, open: false, error: "timed out" }],
    tailnet: null,
    tailnet_ip: null,
    used: "none",
    device: { backend: "builtin", enabled: true, signed_in: true, state: "running", system_detected: false },
  };

  it("home silent and no Tailscale address known here: says so instead of nothing", () => {
    expect(notTriedLine(tr, { ...base, tailnet_not_tried: "no_address" })).toContain(
      "doesn't know this PS5's Tailscale address",
    );
  });

  it("the PS5 is on Tailscale but this device is not: the sign-in line", () => {
    expect(notTriedLine(tr, { ...base, tailnet_ip: "100.64.0.9", tailnet_not_tried: "device_off" })).toContain(
      "Sign in under Settings",
    );
  });

  it("nothing to say when home answered or Tailscale was tried", () => {
    expect(notTriedLine(tr, { ...base, used: "lan" })).toBeNull();
    expect(
      notTriedLine(tr, {
        ...base,
        tailnet_ip: "100.64.0.9",
        tailnet: { backend: "builtin", ip: "100.64.0.9", online: false, checks: [] },
      }),
    ).toBeNull();
    expect(notTriedLine(tr, base)).toBeNull();
  });
});
