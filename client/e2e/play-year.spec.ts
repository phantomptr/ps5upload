import { readFileSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// "Play my year" (#1433), on a mocked engine: the slides over the app, by keys, buttons and swipe,
// and the saved HTML file opened from disk.

const OUT = "../output/playwright/play-year";
const year = new Date().getFullYear();
const H = 3600;
/** An evening or a night of this year, as the browser's clock has it. */
const end = (month: number, day: number, hour: number) => new Date(year, month - 1, day, hour).getTime() / 1000;
const ANN = 11;
const BEN = 0x1eadbeef;
const EVIL = `Kart <img src="https://evil.example/x.png" onerror="alert(1)"> & Friends`;
const GONE = "PPSA02015";

const played = [
  { id: "PPSA00001", name: "The Long Way Home", hue: 20, secs: 0 },
  { id: "PPSA00002", name: EVIL, hue: 200, secs: 0 },
  { id: GONE, name: null, hue: 285, secs: 0 },
  { id: "PPSA00004", name: "Block Builder Ultimate Anniversary Edition", hue: 120, secs: 0 },
  { id: "CUSA00005", name: "Quiet Ocean", hue: 230, secs: 0 },
];

function history() {
  const sessions: { title_id: string; end: number; secs: number; users: number[] }[] = [];
  const add = (id: string, e: number, hours: number, users = [ANN]) => sessions.push({ title_id: id, end: e, secs: hours * H, users });
  for (let d = 1; d <= 9; d++) add("PPSA00001", end(2, d, 23), 3 + (d % 3));
  // Over midnight, and the longest.
  add("PPSA00001", end(2, 15, 4), 7.5);
  for (let m = 3; m <= 10; m++) add("PPSA00002", end(m, 12, 21), 2.5, m % 2 ? [ANN, BEN] : [BEN]);
  for (let d = 1; d <= 5; d++) add(GONE, end(5, d * 3, 22), 3, [BEN]);
  add("PPSA00004", end(8, 2, 16), 6);
  add("CUSA00005", end(9, 9, 20), 1.5);
  sessions.sort((a, b) => a.end - b.end);
  const sum = (of: typeof sessions) => of.reduce<Record<string, number>>((n, s) => ({ ...n, [s.title_id]: (n[s.title_id] ?? 0) + s.secs }), {});
  const all = sum(sessions);
  return {
    sessions,
    titles: played.map((p) => ({ title_id: p.id, name: p.name, secs: p.id === GONE ? 0 : all[p.id], since_secs: all[p.id] })),
    users: [ANN, BEN].map((id) => ({ id, secs: sum(sessions.filter((s) => s.users.includes(id))) })),
  };
}

/** Made-up art: a picture drawn by the browser, so a slide looks like one with a game's own. */
async function paintings(browser: Browser): Promise<Map<string, Buffer>> {
  const page = await browser.newPage();
  const out = new Map<string, Buffer>();
  for (const p of played) {
    for (const [kind, w, h] of [["cover", 384, 384], ["back", 1600, 900]] as const) {
      await page.setViewportSize({ width: w, height: h });
      await page.setContent(
        `<body style="margin:0;height:100vh;background:
          radial-gradient(circle at 72% 30%, hsl(${p.hue + 40} 90% 78%) 0 7%, transparent 7.5%),
          linear-gradient(165deg, transparent 58%, hsl(${p.hue} 45% 22%) 58.3%),
          linear-gradient(195deg, transparent 50%, hsl(${p.hue + 15} 50% 34%) 50.3%),
          linear-gradient(hsl(${p.hue + 30} 65% 55%), hsl(${p.hue} 70% 72%))"></body>`,
      );
      out.set(`${kind}-${p.id}`, await page.screenshot({ type: "jpeg", quality: 85 }));
    }
  }
  await page.close();
  return out;
}

async function open(page: Page, art: Map<string, Buffer>, change: (h: Record<string, unknown>) => unknown = (h) => h) {
  const art_asked: string[] = [];
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    const q = new URL(req.url()).searchParams;
    if (path === "/api/profile/info")
      return { ok: true, uid: ANN, uid_hex: "0x0000000B", username: "Ann", users: [{ uid: ANN, uid_hex: "0x0000000B", username: "Ann" }, { uid: BEN, uid_hex: "0x1EADBEEF", username: "Ben <b>" }], slots: [] };
    if (path === "/api/title-meta/fetch")
      return {
        html: `<title>${GONE}: On the Far Shore</title><meta name="twitter:image" content="https://cdn.prosperopatches.com/titles/${GONE}_ab12/icon0.webp">`,
      };
    if (path === "/api/ps5/trophies/earned") {
      const t = (grade: string, n: number, game: string) => Array.from({ length: n }, (_, i) => ({ game, name: "T", grade, earned_at: end(3, 1 + i, 12) }));
      return {
        whole: true,
        users: [
          { user: "0000000b", trophies: [...t("platinum", 1, "The Long Way Home"), ...t("gold", 4, "G"), ...t("silver", 11, "G"), ...t("bronze", 27, "G")] },
          { user: "1eadbeef", trophies: [...t("platinum", 1, EVIL), ...t("bronze", 9, "G")] },
        ],
      };
    }
    if (path !== "/api/play-history") return {};
    const { sessions, titles, users } = history();
    if (!q.get("from")) return { titles, users: [] };
    return change({
      titles,
      users,
      by: "sessions",
      since: end(2, 1, 12),
      whole: false,
      gaps: false,
      ...(q.get("sessions") === "true" ? { sessions } : {}),
    });
  });
  await page.route(
    (url) => url.pathname === "/api/play-history/art",
    async (route) => {
      const q = new URL(route.request().url()).searchParams;
      const id = q.get("title_id")!;
      art_asked.push(`${q.get("kind")} ${id} ${q.get("from") ?? ""}`.trim());
      const body = art.get(`${q.get("kind")}-${id}`);
      // The deleted game's pictures are only on its page; the last one has none at all.
      if (!body || id === "CUSA00005" || (id === GONE && !q.get("from"))) return route.fulfill({ status: 404, json: { error: "no picture" } });
      return route.fulfill({ contentType: "image/jpeg", body });
    },
  );
  await page.goto("/tasks?tab=tasks&view=stats", { waitUntil: "domcontentloaded" });
  const card = page.getByTestId("play-time");
  await expect(page.getByTestId("play-time-card")).toBeVisible({ timeout: 30_000 });
  // All time says nothing of days: there is no year to play.
  await expect(page.getByTestId("play-year")).toHaveCount(0);
  await card.getByRole("radio", { name: String(year) }).click();
  await expect(page.getByTestId("play-time-card")).toContainText(`My ${year} on PS5`);
  return { art_asked };
}

/** Nothing of the slide on show reaches past the window's sides. */
async function fits(page: Page) {
  const wide = await page.getByTestId("year-slide").evaluate((el) =>
    [...el.querySelectorAll(".yr-body *")].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && (r.left < -0.5 || r.right > window.innerWidth + 0.5);
    }).map((e) => e.className || e.tagName),
  );
  expect(wide).toEqual([]);
}

const shown = (page: Page) => page.getByTestId("year-slide");
/** The pictures are in and the entry movement is over. */
async function settled(page: Page) {
  await shown(page).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
}

test("the slides play over the app by keys and buttons, and are saved as one file", async ({ page, browser }) => {
  const { art_asked } = await open(page, await paintings(browser));
  const slide = shown(page);
  await page.getByTestId("play-year").click();
  await expect(slide).toContainText(`My ${year} on PS5`);
  await expect(slide).toContainText("Games played: 5");
  await expect(slide).toContainText(`since Feb 1, ${year}`);
  await expect(slide).toContainText("On the Far Shore");
  await expect(page.getByTestId("year-place")).toHaveText("1 of 9");
  await expect(slide.locator(".yr-back img")).toBeVisible();
  await expect(slide.locator(".yr-top img")).toHaveCount(4);
  await settled(page);
  await page.screenshot({ path: `${OUT}-cover.png` });
  await fits(page);
  // All of it in an ordinary window, without scrolling.
  expect(await slide.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);

  await page.keyboard.press("ArrowRight");
  await expect(slide).toContainText("The Long Way Home");
  await expect(slide.locator(".yr-fact").first()).toContainText("10");
  await expect(slide).toContainText(`Feb 1, ${year}`);
  await expect(slide).toContainText(`Feb 15, ${year}`);
  await settled(page);
  await page.screenshot({ path: `${OUT}-game.png` });

  await page.getByRole("button", { name: "Next slide" }).click();
  // A name is text, whatever is in it.
  await expect(slide).toContainText(EVIL);
  await expect(slide.locator("img[src^='http']")).toHaveCount(0);
  await page.keyboard.press("ArrowDown");
  await expect(slide).toContainText("On the Far Shore");
  await page.keyboard.press("End");
  await expect(slide).toContainText("Who played");
  await expect(slide).toContainText("Ben <b>");
  await settled(page);
  await page.screenshot({ path: `${OUT}-who.png` });
  await page.keyboard.press("ArrowLeft");
  await expect(slide).toContainText("When you played");
  await expect(slide).toContainText("February");
  await expect(slide).toContainText("7h 30m");
  await expect(slide.locator(".yr-fact").nth(3)).toContainText("9");
  await settled(page);
  await page.screenshot({ path: `${OUT}-when.png` });
  await page.keyboard.press("ArrowLeft");
  await expect(slide).toContainText("Trophies earned");
  await expect(slide.locator(".yr-big")).toHaveText("53");
  await settled(page);
  await page.screenshot({ path: `${OUT}-trophies.png` });

  // Each picture was asked for once; the deleted game's again, from its page.
  const backs = art_asked.filter((a) => a.startsWith("back"));
  expect(backs).toEqual([...new Set(backs)]);
  const at = `https://cdn.prosperopatches.com/titles/${GONE}_ab12`;
  await expect.poll(() => art_asked).toContain(`back ${GONE} ${at}/pic0.webp`);

  const download = page.waitForEvent("download");
  await page.getByTestId("year-save").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(`ps5-my-year-${year}.html`);
  await file.saveAs(`${OUT}.html`);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("year-review")).toHaveCount(0);
  await expect(page.getByTestId("play-year")).toBeFocused();

  const html = readFileSync(`${OUT}.html`, "utf8");
  expect(html.length).toBeLessThan(5_000_000);
  expect(html).not.toMatch(/<script/i);
  const other = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const saved = await other.newPage();
  const asked: string[] = [];
  saved.on("request", (r) => asked.push(r.url().slice(0, 60)));
  await saved.goto(new URL(`../${OUT}.html`, import.meta.url).href);
  await expect(saved.locator(".yr-slide")).toHaveCount(9);
  await expect(saved.locator("body")).toContainText(EVIL);
  // Every picture is in the file, and nothing else was asked for.
  expect(asked.filter((u) => !/^(file|data):/.test(u))).toEqual([]);
  expect(await saved.locator("img").evaluateAll((all) => all.every((i) => (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
  expect(await saved.locator("img").count()).toBe(13);
  await saved.locator(".yr-slide").nth(3).scrollIntoViewIfNeeded();
  await saved.screenshot({ path: `${OUT}-saved.png` });
  await saved.setViewportSize({ width: 360, height: 740 });
  expect(await saved.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await saved.screenshot({ path: `${OUT}-saved-phone.png` });
  await other.close();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true });

  test("a swipe turns the slides, and each fits", async ({ page, browser }) => {
    await open(page, await paintings(browser));
    await page.getByTestId("play-year").tap();
    const slide = shown(page);
    await expect(page.getByTestId("year-place")).toHaveText("1 of 9");
    const swipe = (dx: number, dy = 0) =>
      page.getByTestId("year-review").evaluate(
        (el, [dx, dy]) => {
          const touch = (x: number, y: number) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
          const of = (type: string, t: Touch, down: boolean) =>
            el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: down ? [t] : [], changedTouches: [t] }));
          of("touchstart", touch(180, 300), true);
          of("touchend", touch(180 + dx, 300 + dy), false);
        },
        [dx, dy],
      );
    // Up and down scrolls, and a slip of the finger is no swipe.
    await swipe(-60, 200);
    await swipe(-20);
    await expect(page.getByTestId("year-place")).toHaveText("1 of 9");
    for (let n = 1; n <= 9; n++) {
      await expect(page.getByTestId("year-place")).toHaveText(`${n} of 9`);
      await settled(page);
      await fits(page);
      // The end of a slide can be scrolled clear of the buttons over it.
      const clear = await slide.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        const last = el.querySelector(".yr-body")!.lastElementChild!.getBoundingClientRect().bottom;
        const foot = document.querySelector("[data-testid=year-foot] button")!.getBoundingClientRect().top;
        el.scrollTop = 0;
        return last <= foot;
      });
      expect(clear, `slide ${n}`).toBe(true);
      await page.screenshot({ path: `${OUT}-phone-${n}.png` });
      if (n < 9) await swipe(-120);
    }
    await swipe(-120);
    await expect(page.getByTestId("year-place")).toHaveText("9 of 9");
    await swipe(120);
    await expect(page.getByTestId("year-place")).toHaveText("8 of 9");
    await page.getByTestId("year-close").tap();
    await expect(page.getByTestId("year-review")).toHaveCount(0);
  });
});

test("one user's year names nobody, and less is known without sessions", async ({ page }) => {
  let days = false;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, new Map(), (h) => (days ? { titles: h.titles, by: "days", since: h.since, whole: false, users: [] } : h));
  await page.getByTestId("play-time-user").selectOption({ label: "Ann" });
  await page.getByTestId("play-year").click();
  const slide = shown(page);
  await expect(page.getByTestId("year-place")).toHaveText("1 of 7");
  // No picture anywhere: the games' initials on a plain slide.
  await expect(slide.locator("img")).toHaveCount(0);
  await expect(slide.locator(".yr-cover").first()).toHaveText("TL");
  expect(await slide.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
  await page.keyboard.press("End");
  await expect(slide).toContainText("When you played");
  await page.keyboard.press("ArrowLeft");
  await expect(slide.locator(".yr-big")).toHaveText("43");
  await expect(page.getByTestId("year-review")).not.toContainText("Ann");
  await page.keyboard.press("Escape");

  days = true;
  await page.getByTestId("play-time").getByRole("radio", { name: "All time" }).click();
  await page.getByTestId("play-time").getByRole("radio", { name: String(year) }).click();
  await expect(page.getByTestId("play-time-user")).toHaveCount(0);
  await page.getByTestId("play-year").click();
  // The cover, five games and the trophies.
  await expect(page.getByTestId("year-place")).toHaveText("1 of 7");
  await page.keyboard.press("ArrowRight");
  await expect(slide.locator(".yr-fact")).toHaveCount(0);
});
