import { expect, test, type Page } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// Send text to the PS5 (#1446): the line, its keyboard type, and how the typing goes. The engine is
// a stand-in that "types" five characters a poll.

const TEXT = "http://192.168.1.20:8080/games?q=a_b";

interface Engine {
  started: Array<Record<string, unknown>>;
  stopped: number;
  /** Why it can't be done, for setup. */
  err: string | null;
  ps5Layout: string | null;
  /** The typing breaks off here. */
  breakAt: number | null;
}

async function open(page: Page, over: Partial<Engine> = {}): Promise<Engine> {
  const e: Engine = { started: [], stopped: 0, err: null, ps5Layout: null, breakAt: null, ...over };
  let typed = 0;
  let total = 0;
  let state = "idle";
  let err: string | null = null;
  const now = () => ({ ok: true, state, typed, total, err });
  await seedConsole(page);
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "14.0.22", caps: {} };
    if (path === "/api/ps5/vinput/text/setup")
      return {
        ok: true,
        err: e.err,
        max_chars: 500,
        layouts: [
          { id: "us", cant_type: "" },
          { id: "uk", cant_type: "" },
          { id: "de", cant_type: "^`" },
          { id: "fr", cant_type: "`~" },
          { id: "es", cant_type: "^`~" },
          { id: "it", cant_type: "`~" },
          { id: "ja", cant_type: "" },
        ],
        ps5_layout: e.ps5Layout,
      };
    if (path === "/api/games/installed") return [];
    if (path !== "/api/ps5/vinput/text") return {};
    if (req.method() === "POST") {
      const body = req.postDataJSON() as { text: string };
      e.started.push(body);
      [typed, total, state, err] = [0, body.text.length, "starting", null];
    } else if (req.method() === "DELETE") {
      e.stopped++;
      state = "stopped";
    } else if (state === "starting") {
      state = "typing";
    } else if (state === "typing") {
      typed = Math.min(typed + 5, total);
      if (typed === total) state = "done";
      if (e.breakAt !== null && typed >= e.breakAt) [state, err] = ["failed", "vinput_taken"];
    }
    return now();
  });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  return e;
}

for (const [name, viewport] of [
  ["desktop", { width: 1280, height: 800 }],
  ["phone", { width: 390, height: 844 }],
] as const) {
  test.describe(name, () => {
    test.use({ viewport });

    test("a line is typed on the PS5, with the keyboard type picked once", async ({ page }) => {
      const e = await open(page);
      await page.getByTestId("play-send-text").click({ timeout: 30_000 });
      const field = page.getByTestId("send-text-field");
      await expect(field).toBeFocused();
      const send = page.getByTestId("send-text-send");
      await field.fill(TEXT);
      // No keyboard type yet: nothing is guessed.
      await expect(send).toBeDisabled();
      await page.getByTestId("send-text-layout").selectOption("de");
      await expect(send).toBeEnabled();
      await field.fill(`${TEXT}^é`);
      await expect(page.getByTestId("send-text-problem")).toContainText("^ é");
      await expect(send).toBeDisabled();
      await page.screenshot({ path: test.info().outputPath("cant-type.png") });
      await field.fill(TEXT);
      await expect(page.getByLabel("Press Enter afterwards")).not.toBeChecked();
      await field.press("Enter");
      await expect(page.getByTestId("send-text-status")).toContainText(`of ${TEXT.length} characters typed`);
      await expect(page.getByTestId("send-text-status")).toContainText("10 of");
      await page.screenshot({ path: test.info().outputPath("typing.png") });
      await expect(page.getByTestId("send-text-status")).toContainText("Check it on the TV", { timeout: 15_000 });
      await expect(field).toHaveValue("");
      expect(e.started).toEqual([{ host: "192.168.1.100", text: TEXT, layout: "de", enter: false }]);
      await page.screenshot({ path: test.info().outputPath("done.png") });
      // Kept: the keyboard type. Not kept, anywhere: the text.
      const kept = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
      expect(kept).toContain('send_text_layout');
      expect(kept).not.toContain("8080/games");
      const box = await page.getByRole("dialog").boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
    });

    test("Stop, and closing while it types, end it on the PS5 too", async ({ page }) => {
      const e = await open(page, { ps5Layout: "us" });
      await page.getByTestId("play-send-text").click({ timeout: 30_000 });
      await expect(page.getByText("The PS5 says:")).toBeVisible();
      await page.getByTestId("send-text-field").fill(TEXT);
      await page.getByTestId("send-text-send").click();
      await expect(page.getByTestId("send-text-status")).toContainText("5 of");
      await page.getByTestId("send-text-stop").click();
      await expect(page.getByTestId("send-text-status")).toContainText("Clear the field on the TV");
      await expect(page.getByTestId("send-text-field")).toHaveValue(TEXT);
      await page.screenshot({ path: test.info().outputPath("stopped.png") });
      await page.getByTestId("send-text-send").click();
      await expect(page.getByTestId("send-text-stop")).toBeVisible();
      await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
      await expect(page.getByTestId("send-text")).toHaveCount(0);
      await expect.poll(() => e.stopped).toBe(2);
    });

    test("no virtual keyboard: said, with the way that works", async ({ page }) => {
      await open(page, { err: "vinput_unsupported", ps5Layout: "us" });
      await page.getByTestId("play-send-text").click({ timeout: 30_000 });
      await expect(page.getByTestId("send-text-status")).toContainText("start Play and open the text field there");
      await page.getByTestId("send-text-field").fill("abc");
      await expect(page.getByTestId("send-text-send")).toBeDisabled();
      await page.screenshot({ path: test.info().outputPath("unsupported.png") });
    });
  });
}

test("somebody else takes the keyboard: how far it got is said", async ({ page }) => {
  await open(page, { ps5Layout: "us", breakAt: 10 });
  await page.getByTestId("play-send-text").click({ timeout: 30_000 });
  await page.getByTestId("send-text-field").fill(TEXT);
  await page.getByTestId("send-text-send").click();
  await expect(page.getByTestId("send-text-status")).toContainText("Another device is using");
  await expect(page.getByTestId("send-text-status")).toContainText("10 of");
});

test("the command search opens it for the PS5 on show", async ({ page }) => {
  await open(page, { ps5Layout: "us" });
  await expect(page.getByTestId("play-send-text")).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Control+k");
  // Typed sooner, the letters go nowhere.
  await expect(page.getByRole("dialog").getByRole("textbox")).toBeFocused();
  await page.keyboard.type("send text");
  await page.getByText("Send text to the PS5").click();
  await expect(page.getByTestId("send-text")).toBeVisible();
});
