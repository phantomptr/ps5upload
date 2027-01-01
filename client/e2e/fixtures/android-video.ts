import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

/** The Android app's video bridge (lib/androidVideo.ts, #1358) acted out: its "surface" is a green box
 *  under the whole page, so the page has to be see-through where the picture is, and nowhere else,
 *  to show it. */

const file = readFileSync(fileURLToPath(new URL("./remote-play/h264_1280x720.h264", import.meta.url)));

/** The fixture's parameter sets and its picture. */
export function split(): { header: Buffer; au: Buffer } {
  for (let i = 0; i + 3 < file.length; i++) {
    if (file[i] || file[i + 1] || file[i + 2] !== 1) continue;
    const t = file[i + 3] & 0x1f;
    if (t < 1 || t > 5) continue;
    const at = i > 0 && file[i - 1] === 0 ? i - 1 : i;
    return { header: file.subarray(0, at), au: file.subarray(at) };
  }
  throw new Error("no picture in the fixture");
}

export interface Seen {
  opened: string[];
  closed: number;
  black: boolean;
  fed: { bytes: number; key: boolean; head: string }[];
  /** With `tools`: what it was told to draw with, and the screenshots asked for. */
  plans: string[];
  shots: number;
}

/** Puts the bridge into the page before it loads. `tools`: one that draws with the picture tools and
 *  takes screenshots (from 14.0.26). */
export async function videoBridge(page: Page, tools = false): Promise<void> {
  await page.addInitScript((tools) => {
    const w = window as unknown as Record<string, unknown>;
    const seen: Seen = { opened: [], closed: 0, black: false, fed: [], plans: [], shots: 0 };
    w.__seen = seen;
    const times: number[] = [];
    let pieces: string[] = [];
    const answer = () => JSON.stringify({ s: "ok", q: 0, w: 1280, h: 720, t: times.splice(0) });
    const surface = () => {
      let e = document.getElementById("__surface");
      if (!e) {
        e = document.createElement("div");
        e.id = "__surface";
        e.style.cssText = "position:fixed;z-index:-2147483648;background:rgb(0,255,0);pointer-events:none";
        document.documentElement.append(e);
      }
      return e;
    };
    w.PS5UploadVideo = {
      supported: () => true,
      open: (x: number, y: number, fps: number) => void seen.opened.push(`${x}x${y}@${fps}`),
      feed: (data: string, t: number, key: boolean) => {
        const raw = atob(data);
        seen.fed.push({ bytes: raw.length, key, head: [...raw.slice(0, 5)].map((c) => c.charCodeAt(0)).join(",") });
        times.push(t);
        return answer();
      },
      poll: answer,
      place: (x: number, y: number, width: number, height: number) => {
        const k = window.devicePixelRatio;
        Object.assign(surface().style, { left: `${x / k}px`, top: `${y / k}px`, width: `${width / k}px`, height: `${height / k}px` });
      },
      black: (on: boolean) => void (seen.black = on),
      close: () => void seen.closed++,
      ...(tools && {
        tools: (plan: string) => void seen.plans.push(plan),
        shoot: () => {
          seen.shots++;
          pieces = ["", btoa("a pic"), btoa("ture"), "."];
        },
        shotTaken: () => pieces.shift() ?? "-",
      }),
    };
  }, tools);
}

export const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Seen }).__seen);

/** The colour on the screen at a point of the window. */
export async function colour(page: Page, x: number, y: number): Promise<string> {
  const png = (await page.screenshot({ clip: { x: Math.round(x), y: Math.round(y), width: 1, height: 1 } })).toString("base64");
  return page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const g = new OffscreenCanvas(1, 1).getContext("2d")!;
    g.drawImage(img, 0, 0);
    return [...g.getImageData(0, 0, 1, 1).data.slice(0, 3)].join(",");
  }, png);
}

export const GREEN = "0,255,0";
