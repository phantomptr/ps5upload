import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { ExtraPortsSection, portsProblem } from "./TailnetPorts";
import { parseExtraPorts, tailnetOp, type TailnetExtraPorts } from "../../api/tailnet";

const off: TailnetExtraPorts = { on: false, all: false, list: "", ftp: false, active: 0, total: 0, refused: 0 };
const html = (ports: TailnetExtraPorts | undefined) =>
  renderToStaticMarkup(<ExtraPortsSection ports={ports} busy={false} onSave={() => {}} />);
const tr = (_k: string, vars: Record<string, string | number> | undefined, fallback: string) =>
  fallback.replace(/\{(\w+)\}/g, (_m, k: string) => String(vars?.[k] ?? ""));

afterEach(() => vi.unstubAllGlobals());

describe("Also reach these ports on the PS5 over Tailscale", () => {
  it("reads a list of ports and ranges the way the helper saves it", () => {
    expect(parseExtraPorts("2121, 8084 744,2122-2130,8084,")).toEqual({ ok: true, list: "2121,8084,744,2122-2130" });
    expect(parseExtraPorts("")).toEqual({ ok: true, list: "" });
    expect(parseExtraPorts("9100-9200")).toEqual({ ok: true, list: "9100-9200" }); // around 9181: fine
    for (const bad of ["0", "65536", "2130-2122", "21a", "-5", "5-", "1-2-3", "123456", "2121;2122", "+80"])
      expect(parseExtraPorts(bad)).toMatchObject({ ok: false, err: "bad" });
    expect(parseExtraPorts("9181")).toEqual({ ok: false, err: "reserved", port: 9181 });
    expect(parseExtraPorts("1-1025")).toMatchObject({ ok: false, err: "too_many" });
    const many = Array.from({ length: 33 }, (_, i) => 3000 + i).join(",");
    expect(parseExtraPorts(many)).toMatchObject({ ok: false, err: "too_many" });
    expect(parseExtraPorts(many.slice(0, many.lastIndexOf(",")))).toMatchObject({ ok: true });
  });

  it("says in words what is wrong with the list", () => {
    expect(portsProblem(tr as never, "2121")).toBe("");
    expect(portsProblem(tr as never, "9182")).toContain("Port 9182 is used by PS5Upload");
    expect(portsProblem(tr as never, "1-5000")).toContain("All TCP ports");
    expect(portsProblem(tr as never, "ftp")).toContain("from 1 to 65535");
  });

  it("is off by default, and shows nothing for an older helper", () => {
    expect(html(undefined)).toBe("");
    const out = html(off);
    expect(out).toContain("Also reach these ports on the PS5 over Tailscale");
    expect(out).toContain("All TCP ports");
    expect(out).toContain("Make FTP passive mode work on port 2121");
    expect(out).not.toContain('data-testid="tailnet-ports-all-warn"');
    expect(out).not.toContain('data-testid="tailnet-ports-counts"');
    expect(out).not.toMatch(/data-testid="tailnet-ports-all"[^>]*checked/);
  });

  it("warns that All TCP ports opens every service, and shows the counters while on", () => {
    const out = html({ ...off, on: true, all: true, active: 2, total: 5, refused: 1 });
    expect(out).toContain('data-testid="tailnet-ports-all-warn"');
    expect(out).toContain("Every service on this PS5 becomes reachable to the devices allowed above");
    expect(out).toContain("2 open now, 5 since Tailscale started, 1 refused");
    // the list is not used while every port is on
    expect(out).toMatch(/data-testid="tailnet-ports-list"[^>]*disabled|disabled[^>]*data-testid="tailnet-ports-list"/);
  });

  it("shows the saved list and the FTP helper", () => {
    const out = html({ ...off, on: true, list: "2121,8084", ftp: true });
    expect(out).toContain('value="2121,8084"');
    expect(out).toMatch(/checked[^>]*data-testid="tailnet-ports-ftp"|data-testid="tailnet-ports-ftp"[^>]*checked/);
    expect(out).not.toContain('data-testid="tailnet-ports-problem"');
  });

  it("sends op ports with only the fields that change", async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    await tailnetOp("192.0.2.9", "ports", { extra_ports: "2121,8084" });
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ addr: "192.0.2.9", op: "ports", extra_ports: "2121,8084" });
    await tailnetOp("192.0.2.9", "ports", { all_ports: true });
    expect(JSON.parse(String(f.mock.calls[1][1]?.body))).toEqual({ addr: "192.0.2.9", op: "ports", all_ports: true });
  });
});
