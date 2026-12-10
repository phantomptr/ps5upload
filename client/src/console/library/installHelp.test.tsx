import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { t } from "../strings";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { InstallHelpButtons, InstallHelpLines, InstallHelpNote, InstallHelpStatus, InstallHelpStopDialog } from "./InstallHelpViews";
import { InstallConfirm, InstallNow } from "./Library";
import {
  askBody,
  askErrorText,
  askInstall,
  cutBytes,
  helpLine,
  offersFor,
  parseInstallHelp,
  shownRequests,
  stopInstallHelp,
  type HelpRequest,
} from "./installHelp";
import type { Entry } from "./model";
import type { QueueItem } from "../queue/queue";

const NAS = { engine: "00112233445566778899aabbccddeeff", name: "My NAS", shares: ["3fa2c1d0"] };
const REQ: HelpRequest = {
  id: 7,
  engine: NAS.engine,
  name: "My NAS",
  title: "A Game",
  state: "running",
  percent: 41.7,
  part: 0,
  parts: 1,
  reason: "",
  note: "",
  stopping: false,
  bytesDone: 0,
  bytesTotal: 0,
  elapsedS: null,
};
const req = (over: Partial<HelpRequest>): HelpRequest => ({ ...REQ, ...over });

afterEach(() => vi.unstubAllGlobals());

describe("Install through a computer (#1170)", () => {
  it("reads the helper's answer, leaving out what makes no sense", () => {
    expect(parseInstallHelp(null)).toEqual({ offers: [], requests: [] });
    expect(parseInstallHelp({ offers: [NAS, { engine: "x" }, 3], requests: [REQ, { id: 0 }, { id: 2, state: "odd" }] })).toEqual({
      offers: [NAS],
      requests: [REQ],
    });
  });

  it("is offered only for packages on one share the computer has", () => {
    const h = { offers: [NAS], requests: [] };
    const at = (p: string) => `smb://3fa2c1d0/${p}`;
    expect(offersFor(h, [at("Games/a.pkg")])).toEqual([NAS]);
    expect(offersFor(h, [at("a.pkg"), at("b.FPKG")])).toEqual([NAS]);
    expect(offersFor(h, ["smb://0badc0de/a.pkg"])).toEqual([]);
    expect(offersFor(h, [at("a.pkg"), "smb://0badc0de/a.pkg"])).toEqual([]);
    expect(offersFor(h, ["/mnt/usb0/a.pkg"])).toEqual([]);
    expect(offersFor(h, [at("a.pkg"), "/mnt/usb0/a.pkg"])).toEqual([]);
    expect(offersFor(h, [])).toEqual([]);
    expect(offersFor(h, [1, 2, 3, 4, 5].map((n) => at(`${n}.pkg`)))).toEqual([]);
  });

  it("asks with the packages, the replacement and the new name", () => {
    const a = "smb://3fa2c1d0/a.pkg";
    const b = "smb://3fa2c1d0/b.pkg";
    expect(askBody({ engine: "e", paths: [a], name: "Game\n" })).toEqual({ engine: "e", paths: [a], name: "Game" });
    expect(askBody({ engine: "e", paths: [a, b], name: "G", replace: true, rename: { at: b, name: "New", all: true } })).toEqual({
      engine: "e",
      paths: [a, b],
      name: "G",
      replace: true,
      rename: "New",
      rename_at: 1,
      rename_all: true,
    });
    // The helper takes a name of up to 127 bytes.
    expect(new TextEncoder().encode(askBody({ engine: "e", paths: [a], name: "ゲーム".repeat(40) }).name as string).length).toBeLessThanOrEqual(120);
    expect(cutBytes("aé", 2)).toBe("a");
  });

  it("without an offer the install dialog is as it was", () => {
    const entry = { key: "k", at: "smb://3fa2c1d0/a.pkg", name: "a.pkg", title: "A Game", kind: "pkg", type: "game", version: "1.00", size: 1 } as Entry;
    const html = renderToStaticMarkup(<InstallConfirm ask={{ entries: [entry] }} onInstall={() => {}} onCancel={() => {}} />);
    expect(html).toContain("A Game");
    expect(html).not.toContain("Install through");
    expect(html).not.toContain("data-install-help");
    expect(html).not.toContain("has-lead");
    expect(renderToStaticMarkup(<InstallHelpNote offers={[]} error={null} />)).toBe("");
    expect(renderToStaticMarkup(<InstallHelpStatus />)).toBe("");
  });

  it("an offer is the first choice, with what it means", () => {
    const buttons = (focusFirst: boolean) => (
      <InstallHelpButtons offers={[NAS]} disabled={false} danger={false} focusFirst={focusFirst} onPick={() => {}} />
    );
    const dialog = (focusLead: boolean) =>
      renderToStaticMarkup(
        <ConfirmDialog title={t("cw_lib_confirm_title")} confirmLabel="Let this PS5 install it" lead={buttons(focusLead)} leadKey="e" focusLead={focusLead} onConfirm={() => {}} onCancel={() => {}} />,
      );
    const order = dialog(true).split("<button").slice(1);
    expect(order).toHaveLength(3);
    expect(order[0]).toContain("Install through My NAS");
    expect(order[0]).toContain("is-primary");
    expect(order[0]).toContain("data-nav-default");
    expect(order[1]).not.toContain("data-nav-default");
    expect(order[2]).toContain("Let this PS5 install it");
    expect(order[2]).not.toContain("is-primary");
    // One that replaces the game: the dialog still starts on Cancel.
    const careful = dialog(false).split("<button").slice(1);
    expect(careful[0]).not.toContain("data-nav-default");
    expect(careful[1]).toContain("data-nav-default");
    expect(renderToStaticMarkup(<InstallHelpNote offers={[NAS]} error={null} />)).toContain("2.5G USB network adapter");
    const refused = renderToStaticMarkup(<InstallHelpNote offers={[]} error={askErrorText(new ApiError(409, "not_offered"))} />);
    expect(refused).toContain("It did not answer.");
    expect(askErrorText(new ApiError(401, "token"))).toBeNull();
    expect(askErrorText(new ApiError(409, "busy"))).toContain("Another install is running");
  });

  it("says how it goes, and how it ended", () => {
    expect(helpLine(req({ state: "waiting" })).text).toBe("A Game: asking My NAS to install it…");
    expect(helpLine(REQ).text).toBe("A Game: My NAS is installing it · 41%");
    expect(helpLine(req({ parts: 2, part: 1 })).text).toContain("A Game (2/2)");
    expect(helpLine(req({ stopping: true })).text).toContain("stopping");
    expect(helpLine(req({ state: "done", note: "name_kept" })).text).toBe(
      "A Game: installed through My NAS. The new name could not be set, so it has its own.",
    );
    expect(helpLine(req({ state: "failed", reason: "cancelled" }))).toEqual({ tone: "info", text: "A Game: the install was stopped." });
    const late = helpLine(req({ state: "failed", reason: "not_taken" }));
    expect(late.tone).toBe("error");
    expect(late.text).toContain("It did not answer.");
    expect(late.text).toContain("You can still install it here");
    // It may still be running: nothing invites a second install.
    expect(helpLine(req({ state: "failed", reason: "lost" })).text).not.toContain("You can still install it here");
    expect(helpLine(req({ state: "failed", reason: "base_missing" })).text).toContain("The game itself is not installed");
    expect(helpLine(req({ state: "failed", reason: "sony_refused" })).text).toContain("Open PS5Upload on it");
  });

  it("shows how far it is only where that is known (#1170)", () => {
    const lines = (over: Partial<HelpRequest>) =>
      renderToStaticMarkup(<InstallHelpLines requests={[req(over)]} onStop={() => {}} onDismiss={() => {}} />);
    const known = lines({ bytesDone: 5 * 2 ** 30, bytesTotal: 12 * 2 ** 30, elapsedS: 65 });
    expect(known).toContain('role="progressbar"');
    expect(known).toContain("5.00 GiB of 12.0 GiB");
    expect(known).toContain("1m 5s elapsed");
    // An older computer or helper says no bytes: the percent alone, no bar and no invented speed.
    expect(lines({})).not.toContain("progressbar");
    expect(lines({})).toContain("41%");
    expect(lines({ state: "done", bytesDone: 5, bytesTotal: 5 })).not.toContain("progressbar");
    expect(parseInstallHelp({ requests: [{ ...REQ, bytes_done: 5, bytes_total: 8, elapsed_s: 3 }] }).requests[0]).toMatchObject({
      bytesDone: 5,
      bytesTotal: 8,
      elapsedS: 3,
    });
  });

  it("the PS5's own install shows its bytes and time too", () => {
    const item = { id: 3, kind: "install", state: "running", step: 2, via: "stream", replace: false, src: "smb://3fa2c1d0/a.pkg", dest: "", name: "A Game", key: "k", job: "j", error: "", wait: "", elapsed_s: 125, bytes_done: 2 ** 30, bytes_total: 4 * 2 ** 30, cancel: false } as QueueItem;
    const now = (i: QueueItem, keys?: string[]) => renderToStaticMarkup(<InstallNow queue={{ paused: false, reason: "", items: [i] }} keys={keys} />);
    expect(now(item)).toContain("A Game");
    expect(now(item)).toContain("25%");
    expect(now(item)).toContain("2m 5s elapsed");
    expect(now(item, ["other"])).toBe("");
    expect(now({ ...item, state: "done" })).toBe("");
    expect(now({ ...item, bytes_total: 0 })).not.toContain("progressbar");
  });

  it("Stop asks first", () => {
    const html = renderToStaticMarkup(<InstallHelpStopDialog request={REQ} onClose={() => {}} />);
    expect(html).toContain("Stop this install?");
    expect(html).toContain("My NAS stops sending the game.");
    expect(html).toMatch(/data-nav-default[^>]*>\s*<span>Cancel/);
  });

  it("shows what runs, and the end of what this page saw, until dismissed", () => {
    const h = { offers: [], requests: [REQ, req({ id: 8, state: "failed" }), req({ id: 9, state: "done" })] };
    const ids = (saw: number[], gone: number[]) => shownRequests(h, new Set(saw), new Set(gone)).map((r) => r.id);
    expect(ids([], [])).toEqual([7]);
    expect(ids([8, 9], [9])).toEqual([7, 8]);
    const html = renderToStaticMarkup(<InstallHelpLines requests={[REQ, req({ id: 8, state: "failed" })]} onStop={() => {}} onDismiss={() => {}} />);
    expect(html).toContain('data-action="lib-ihelp-stop"');
    expect(html).toContain('data-action="lib-ihelp-dismiss"');
    expect(renderToStaticMarkup(<InstallHelpLines requests={[req({ stopping: true })]} onStop={() => {}} onDismiss={() => {}} />)).not.toContain("button");
  });
});

describe("the calls", () => {
  const calls: { path: string; body: unknown }[] = [];
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input).split("?")[0];
        if (path === "/api/token") return new Response(JSON.stringify({ token: "t" }));
        calls.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });
        if (path === "/api/install-help/request") return new Response(JSON.stringify({ id: 7 }));
        if (path === "/api/install-help/cancel") return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        return new Response(JSON.stringify({ offers: [NAS], requests: [REQ] }));
      }),
    );
  });

  it("asks, then reads how it goes; a Stop too late is not an error", async () => {
    await askInstall({ engine: NAS.engine, paths: ["smb://3fa2c1d0/a.pkg"], name: "A Game" });
    expect(calls.map((c) => c.path)).toEqual(["/api/install-help/request", "/api/install-help"]);
    expect(calls[0].body).toEqual({ engine: NAS.engine, paths: ["smb://3fa2c1d0/a.pkg"], name: "A Game" });
    await stopInstallHelp(7);
    expect(calls[2]).toEqual({ path: "/api/install-help/cancel", body: { id: 7 } });
  });
});
