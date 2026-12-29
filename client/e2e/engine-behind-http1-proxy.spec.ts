import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, test, type Page } from "@playwright/test";

import { seedConsole } from "./fixtures/engine";

// The web UI over HTTP/1.1 from an engine without internet (#1406): a browser opens about six
// connections to a server, dozens of game names each held one for 5 s, and the check whether the
// engine is alive waited behind them until the page said "engine unreachable" over an engine that
// was fine. Playwright's own routing answers before the browser takes a connection, so the page and
// its API come from a real server here.

const U = 0x10000000;
const GAMES = Array.from({ length: 60 }, (_, i) => `PPSA${String(20001 + i)}`);
const DOWN = /cannot reach its engine/i;

type Answer = { status?: number; body: unknown; after?: number };

/** The app (from the dev server) and an engine, on one port, HTTP/1.1 only. */
class Site {
  private server: Server;
  url = "";
  /** What of `/api/…` is being answered now, and the most there was at once. */
  busy = new Map<string, number>();
  most = new Map<string, number>();
  asked: { path: string; at: number; body: string }[] = [];
  /** Set: nothing is answered any more, as when the machine was switched off. */
  silent = false;
  /** Answers other than the usual ones. */
  answer: (path: string) => Answer | undefined = () => undefined;

  constructor(private readonly app: string) {
    this.server = createServer((req, res) => void this.serve(req, res));
  }
  async listen() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async close() {
    const closed = new Promise<void>((r) => this.server.close(() => r()));
    this.server.closeAllConnections();
    await closed;
  }
  private async serve(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (this.silent) return;
    if (!path.startsWith("/api/")) {
      req.pipe(
        httpRequest(`${this.app}${req.url}`, { method: req.method, headers: { ...req.headers, host: new URL(this.app).host } }, (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        }).on("error", () => res.destroy()),
      );
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    this.asked.push({ path, at: Date.now(), body });
    const now = (this.busy.get(path) ?? 0) + 1;
    this.busy.set(path, now);
    this.most.set(path, Math.max(now, this.most.get(path) ?? 0));
    const a = this.answer(path) ?? { body: engineSays(path) };
    if (a.after) await new Promise((r) => setTimeout(r, a.after));
    this.busy.set(path, this.busy.get(path)! - 1);
    if (this.silent || res.destroyed) return;
    res.writeHead(a.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(a.body));
  }
}

function engineSays(path: string): unknown {
  if (path === "/api/version") return { version: "14.0.14", caps: {} };
  if (path === "/api/ps5/status")
    return { ok: true, version: "14.0.14", ucred_elevated: true, ps5_kernel: "releases/10.00", instance_id: 1, command_count: 1 };
  if (path === "/api/profile/info")
    return { ok: true, uid: U, uid_hex: "10000000", username: "Ann", users: [{ uid: U, uid_hex: "10000000", username: "Ann" }], slots: [] };
  // The console knows one game's name; the others are only known online.
  if (path === "/api/ps5/apps/installed") return { titles: [{ title_id: GAMES[0], title_name: "Astro Bot" }], incomplete: false };
  if (path === "/api/ps5/saves/list")
    return {
      saves: GAMES.map((id, i) => ({
        title_id: id,
        user_id: U,
        path: `/user/home/10000000/savedata_prospero/${id}`,
        size: 1_572_864,
        mtime: 1_761_800_000 - i,
        kind: "ps5",
      })),
    };
  if (path === "/api/save-backup")
    return { settings: { enabled: true, dir: "/backups", keep: 5, hosts: [] }, status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null } };
  if (path === "/api/save-backup/list") return { backups: [] };
  return {};
}

const TITLES = "/api/title-meta/fetch";
/** An engine before 14.0.17 without internet: each game waits out the name lookup. */
const waitsForEachGame = (path: string): Answer | undefined =>
  path === TITLES ? { status: 502, body: { error: "title-meta fetch: timeout: global" }, after: 5000 } : undefined;

let site: Site;
test.beforeEach(async ({ baseURL }) => {
  site = new Site(baseURL!);
  await site.listen();
});
test.afterEach(() => site.close());

const banner = (page: Page) => page.getByRole("alert").filter({ hasText: DOWN });

/** Every look at the page while `ms` pass: when the warning was there. */
async function warnings(page: Page, ms: number): Promise<number[]> {
  const from = Date.now();
  const seen: number[] = [];
  while (Date.now() - from < ms) {
    if (await banner(page).count()) seen.push(Date.now() - from);
    await page.waitForTimeout(250);
  }
  return seen;
}

async function openSaves(page: Page) {
  await seedConsole(page);
  await page.goto(`${site.url}/saves`, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("save-row").first()).toBeVisible({ timeout: 60_000 });
}

const askedFor = (path: string) => site.asked.filter((a) => a.path === path);

test("sixty game names without internet don't make the engine look dead", async ({ page }) => {
  site.answer = waitsForEachGame;
  await openSaves(page);
  expect(await warnings(page, 45_000)).toEqual([]);
  expect(site.most.get(TITLES)).toBe(2);
  // The check goes out on time: every 5 s, not once the names are through.
  const probes = askedFor("/api/version").map((a) => a.at);
  const gaps = probes.slice(1).map((at, i) => at - probes[i]);
  expect(Math.max(...gaps)).toBeLessThan(8000);
});

test("the engine's word that the internet is gone ends the asking, and names come when it is back", async ({ page }) => {
  let internet = false;
  site.answer = (path) => {
    if (path !== TITLES) return undefined;
    if (!internet) return { status: 503, body: { error: "title-meta offline for 5 s: prosperopatches.com could not be reached (io)" } };
    const id = /PPSA\d{5}/.exec(site.asked.at(-1)!.body)![0];
    return { body: { html: `<html><head><title>${id}: Online ${id}</title></head></html>` } };
  };
  await openSaves(page);
  const row = page.getByTestId("save-row");
  // The console's own name shows all the same.
  await expect(row.first()).toContainText("Astro Bot");
  await expect(row.nth(1)).toContainText(GAMES[1]);
  await page.waitForTimeout(3000);
  expect(askedFor(TITLES).length).toBeLessThanOrEqual(2);

  internet = true;
  await expect(row.nth(1)).toContainText(`Online ${GAMES[1]}`, { timeout: 15_000 });
  await expect(row.last()).toContainText(`Online ${GAMES.at(-1)}`, { timeout: 15_000 });
  // The rows on the screen came first.
  const named = askedFor(TITLES).map((a) => /PPSA\d{5}/.exec(a.body)![0]);
  expect(named.lastIndexOf(GAMES[1])).toBeLessThan(named.lastIndexOf(GAMES.at(-1)!));
});

/** A console that went away: whatever is asked about it takes 40 s, and that is more than the
 *  browser's six connections can hold. */
const slowConsole = (path: string): Answer | undefined =>
  path.startsWith("/api/ps5/") || path.startsWith("/api/profile/") ? { status: 502, body: { error: "timed out" }, after: 40_000 } : undefined;

const engineUp = (page: Page) => page.locator('.shell-statusbar [data-light="up"]');

test("slow answers on every connection don't make the engine look dead", async ({ page }) => {
  await openSaves(page);
  await expect(engineUp(page)).toBeVisible();
  site.answer = slowConsole;
  await page.getByRole("button", { name: "Refresh" }).first().click();
  expect(await warnings(page, 50_000)).toEqual([]);
});

for (const [name, die, busy] of [
  ["that stopped", () => site.close(), false],
  ["that went silent", () => void (site.silent = true), false],
  ["that went silent while every connection was taken", () => void (site.silent = true), true],
] as const) {
  test(`an engine ${name} is still reported within seconds`, async ({ page }) => {
    await openSaves(page);
    await expect(engineUp(page)).toBeVisible();
    if (busy) {
      site.answer = slowConsole;
      await page.getByRole("button", { name: "Refresh" }).first().click();
      await page.waitForTimeout(12_000);
      expect(await banner(page).count()).toBe(0);
    }
    await die();
    // 8 to 12 s, as before.
    await expect(banner(page)).toBeVisible({ timeout: 25_000 });
  });
}
