import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { ExtraEndpointsSection, endpointsProblem } from "./TailnetEndpoints";
import { parseExtraEndpoints, tailnetOp, type TailnetExtraEndpoints } from "../../api/tailnet";

const none: TailnetExtraEndpoints = { list: "", max: 4, hits: 0 };
const html = (endpoints: TailnetExtraEndpoints | undefined, udpPort = 41641) =>
  renderToStaticMarkup(
    <ExtraEndpointsSection endpoints={endpoints} udpPort={udpPort} lanAddr="192.168.1.20" busy={false} onSave={() => {}} />,
  );
const tr = (_k: string, vars: Record<string, string | number> | undefined, fallback: string) =>
  fallback.replace(/\{(\w+)\}/g, (_m, k: string) => String(vars?.[k] ?? ""));

afterEach(() => vi.unstubAllGlobals());

describe("Extra public address", () => {
  it("reads IPv4 addresses with a port the way the PS5 saves them", () => {
    expect(parseExtraEndpoints("203.0.113.5:40000, 198.51.100.7:1 203.0.113.5:40000,")).toEqual({
      ok: true,
      list: "203.0.113.5:40000,198.51.100.7:1",
    });
    expect(parseExtraEndpoints("")).toEqual({ ok: true, list: "" });
    expect(parseExtraEndpoints("172.32.0.1:1 100.128.0.1:1 223.255.255.254:65535")).toMatchObject({ ok: true });
    for (const bad of ["203.0.113.5", "203.0.113.5:0", "203.0.113.5:65536", "vps.example.com:40000", "203.0.113.256:1", "01.2.3.4:5", "1.2.3.4:5;6.7.8.9:1"])
      expect(parseExtraEndpoints(bad)).toMatchObject({ ok: false, err: "bad" });
    for (const v6 of ["[2001:db8::1]:40000", "2001:db8::1:40000"]) expect(parseExtraEndpoints(v6)).toMatchObject({ ok: false, err: "ipv6" });
    for (const priv of ["192.168.1.20:41641", "10.0.0.1:1", "172.16.0.1:1", "100.64.0.1:1", "127.0.0.1:1", "169.254.1.1:1", "0.0.0.0:1", "224.0.0.1:1"])
      expect(parseExtraEndpoints(priv)).toMatchObject({ ok: false, err: "not_public", item: priv });
    expect(parseExtraEndpoints("1.1.1.1:1,1.1.1.2:1,1.1.1.3:1,1.1.1.4:1,1.1.1.5:1")).toMatchObject({ ok: false, err: "too_many" });
  });

  it("says in words what is wrong", () => {
    expect(endpointsProblem(tr as never, "203.0.113.5:40000")).toBe("");
    expect(endpointsProblem(tr as never, "192.168.1.20:41641")).toContain("192.168.1.20:41641 isn't a public internet address");
    expect(endpointsProblem(tr as never, "[::1]:5")).toContain("IPv6");
    expect(endpointsProblem(tr as never, "vps.example:1")).toContain("like 203.0.113.5:40000");
  });

  it("is folded away and empty by default, and shows nothing for an older helper", () => {
    expect(html(undefined)).toBe("");
    const out = html(none);
    expect(out).toContain("Extra public address (advanced)");
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain('data-testid="tailnet-xep-list"');
  });

  it("opens when set, and names the PS5's Tailscale port to forward to", () => {
    const out = html({ list: "203.0.113.5:40000", max: 4, hits: 2 }, 41641);
    expect(out).toContain('aria-expanded="true"');
    expect(out).toContain('value="203.0.113.5:40000"');
    expect(out).toContain("UDP 192.168.1.20:41641");
    expect(out).toContain("reached this PS5 2 times");
    expect(out).not.toContain('data-testid="tailnet-xep-problem"');
    // a port the PS5 had to take instead is the one named
    expect(html({ list: "203.0.113.5:40000", max: 4, hits: 0 }, 50123)).toContain("UDP 192.168.1.20:50123");
  });

  it("sends op endpoints with the whole list", async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    await tailnetOp("192.0.2.9", "endpoints", { extra_endpoints: "203.0.113.5:40000" });
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ addr: "192.0.2.9", op: "endpoints", extra_endpoints: "203.0.113.5:40000" });
    await tailnetOp("192.0.2.9", "endpoints", { extra_endpoints: "" });
    expect(JSON.parse(String(f.mock.calls[1][1]?.body))).toEqual({ addr: "192.0.2.9", op: "endpoints", extra_endpoints: "" });
  });
});
