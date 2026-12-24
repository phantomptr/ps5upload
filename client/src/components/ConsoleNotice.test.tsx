import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { ConnectionGate } from "./ConnectionGate";
import { useConnectionStore, type ConnectionState } from "../state/connection";
import { useRosterStore } from "../state/roster";

const HOST = "192.168.1.100";
const conn = useConnectionStore.getInitialState();
const roster = useRosterStore.getInitialState();
const was = { conn: { ...conn }, roster: { ...roster } };

/** A server render reads the stores' initial state. */
function view(state: Partial<ConnectionState>, keys: Record<string, string> = {}, require?: "host" | "payload") {
  Object.assign(conn, { host: HOST, engineStatus: "up" }, state);
  Object.assign(roster, { profiles: [{ id: "p1", name: "Living room", host: HOST, ...keys }] });
  return renderToStaticMarkup(
    <MemoryRouter>
      <ConnectionGate require={require}>
        <main data-screen />
      </ConnectionGate>
    </MemoryRouter>,
  );
}

afterEach(() => {
  Object.assign(conn, was.conn);
  Object.assign(roster, was.roster);
});

describe("what a console screen says while its console cannot be used", () => {
  it("in rest mode: calm, with Wake when this console can be woken", () => {
    const html = view({ payloadStatus: "down", power: "rest" }, { wake_credential: "123" });
    expect(html).toContain("Your PS5 is in rest mode");
    expect(html).toContain("then send the helper.");
    expect(html).toContain(">Wake<");
    expect(html).not.toContain("Helper isn&#x27;t running");
  });

  it("offers Wake & sign in when the session keys are stored", () => {
    expect(view({ payloadStatus: "down", power: "rest" }, { wake_regist_key: "aa", wake_rp_key: "bb" })).toContain(
      "Wake &amp; sign in",
    );
  });

  it("in rest mode without a stored credential: no Wake button", () => {
    const html = view({ payloadStatus: "down", power: "rest" });
    expect(html).toContain("Wake it with the controller");
    expect(html).not.toContain("console-next-wake");
  });

  it("not answering: a sleeping PS5 can look like this, so Wake is offered here too", () => {
    const html = view({ payloadStatus: "down", power: "unreachable" }, { wake_credential: "123" });
    expect(html).toContain("Your PS5 isn&#x27;t answering");
    expect(html).toContain("Features Available in Rest Mode");
    expect(html).toContain(">Wake<");
    expect(html).toContain("Open Connection");
    // And its address may have changed: with or without Wake, it can be looked for from here.
    expect(html).toContain("Look for it");
    expect(view({ payloadStatus: "down", power: "unreachable" })).toContain("Look for it");
  });

  it("not let in yet: says so with Pair, instead of opening the screen as if it worked", () => {
    const html = view({ payloadStatus: "up", session: "needs_pairing" });
    expect(html).not.toContain("data-screen");
    expect(html).toContain("console-next-pair");
  });

  it("no helper: Send helper; none added yet: Add a PS5; checking: no button", () => {
    expect(view({ payloadStatus: "down", power: "awake" })).toContain("Send helper");
    const none = view({ host: "", payloadStatus: "unknown" });
    expect(none).toContain("Add a PS5");
    expect(none).not.toContain("Open Connection");
    const checking = view({ payloadStatus: "unknown" });
    expect(checking).toContain("Checking your PS5…");
    expect(checking).not.toContain("<button");
  });

  it("ready opens the screen; a screen that probes on its own needs only an address", () => {
    expect(view({ payloadStatus: "up", session: "connected" })).toContain("data-screen");
    expect(view({ payloadStatus: "down" }, {}, "host")).toContain("data-screen");
    expect(view({ engineStatus: "down" }, {}, "host")).not.toContain("data-screen");
  });
});
