import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("../../../lib/tauriEnv", () => ({ isTauriEnv: () => true }));

import { EMPTY_HOST_RUNTIME, useConnectionStore } from "../../../state/connection";
import { usePayloadPlaylistsStore } from "../../../state/payloadPlaylists";
import { cardStatus } from "./model";
import { SetupChecklist, whyText } from "./SetupChecklist";

const HOST = "192.168.1.100";
const conn = useConnectionStore.getInitialState();
const lists = usePayloadPlaylistsStore.getInitialState();
const was = { conn: { ...conn }, lists: { ...lists } };
afterEach(() => {
  Object.assign(conn, was.conn);
  Object.assign(lists, was.lists);
});

const view = (loader: "up" | "down" | null = "up") => {
  Object.assign(conn, { host: HOST });
  const status = cardStatus({
    host: HOST,
    runtime: { ...EMPTY_HOST_RUNTIME, payloadStatus: "down", power: "awake", loader },
    tailnet: null,
    appVersion: "14.0.0",
    stopped: false,
    sending: false,
  });
  return renderToStaticMarkup(
    <MemoryRouter>
      <SetupChecklist host={HOST} status={status} active />
    </MemoryRouter>,
  );
};
/** The main (accent-filled) buttons on show. */
const primaries = (html: string) => html.match(/<button[^>]*--accent-fill[^>]*>.*?<\/button>/g) ?? [];

describe("step 2 has one main button", () => {
  it("Send helper, with everything else folded away", () => {
    const html = view();
    expect(primaries(html)).toHaveLength(1);
    expect(primaries(html)[0]).toContain("Send helper");
    expect(html).toContain('data-testid="consoles-other-ways"');
    expect(html).not.toContain("Open setup wizard");
    expect(html).not.toContain("step 2");
  });

  it("Bring up PS5 for a console with a bring-up playlist, and Send helper beside it", () => {
    Object.assign(lists, {
      playlists: [{ id: "pl", name: "My boot", steps: [{ path: "/kstuff.elf", sleepMs: 0 }] }],
      autoLoader: { enabled: false, playlistId: null, bringUpPlaylistId: "pl" },
    });
    const html = view();
    expect(primaries(html)).toHaveLength(1);
    expect(primaries(html)[0]).toContain("Bring up PS5");
    expect(html).toContain('data-testid="consoles-send-helper"');
  });

  it("the loader note shows only when no loader runs", () => {
    expect(view("up")).not.toContain("consoles-elfldr");
    expect(view("down")).toContain("consoles-elfldr");
  });
});

describe("why a PS5 doesn't answer", () => {
  const tr = ((_k: string, vars?: Record<string, string>, text?: string) =>
    (text ?? "").replace(/\{(\w+)\}/g, (_m, k: string) => vars?.[k] ?? "")) as unknown as Parameters<typeof whyText>[0];

  it("names the VPN, and the two networks", () => {
    expect(whyText(tr, HOST, { cause: "vpn", name: "utun4" }, "closed")).toContain("(utun4)");
    const other = whyText(tr, `${HOST}:9120`, { cause: "other_network", own: "192.168.0.36" }, "closed");
    expect(other).toContain(`(${HOST})`);
    expect(other).toContain("(192.168.0.36)");
  });

  it("keeps the system's own instructions when the system blocks the app", () => {
    expect(whyText(tr, HOST, { cause: "blocked" }, "Tap Allow at the top")).toBe("Tap Allow at the top");
  });
});
