import { expect, test } from "@playwright/test";

// Upscaling (FSR 1, lib/rpPicture.ts) measured in a real browser's WebGL 2: a sharp picture
// halved, then brought back to full size by the browser's own smooth scaling and by FSR 1. FSR 1
// must come closer to the original and keep edges crisper, the right way up.

test("FSR 1 brings a halved picture back closer to the original than smooth scaling", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const r = await page.evaluate(async () => {
    const { PicturePass, DEFAULT_PICTURE } = await import("/src/lib/rpPicture.ts");
    const W = 640;
    const H = 360;
    // A picture with what games have: hard and diagonal edges, text, curves, gradients.
    const orig = new OffscreenCanvas(W, H);
    const g = orig.getContext("2d")!;
    const grad = g.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, "#1b2a49");
    grad.addColorStop(1, "#c96f2d");
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);
    g.fillStyle = "#f2f2f2";
    g.font = "bold 34px sans-serif";
    g.fillText("PS5 Remote Play 1080p", 24, 60);
    g.font = "18px sans-serif";
    g.fillText("The quick brown fox jumps over the lazy dog", 24, 100);
    g.strokeStyle = "#ffe14d";
    g.lineWidth = 3;
    for (let i = 0; i < 9; i++) {
      g.beginPath();
      g.moveTo(30 + i * 22, 340);
      g.lineTo(150 + i * 40, 140);
      g.stroke();
    }
    g.fillStyle = "#2ec4b6";
    g.beginPath();
    g.arc(480, 240, 80, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#000";
    g.fillRect(420, 120, 8, 200);
    // The top-left marker tells which way up a result is.
    g.fillStyle = "#ff0000";
    g.fillRect(0, 0, 12, 12);

    const small = new OffscreenCanvas(W / 2, H / 2);
    const s = small.getContext("2d")!;
    s.imageSmoothingQuality = "high";
    s.drawImage(orig, 0, 0, W / 2, H / 2);

    const pixels = (c: OffscreenCanvas | HTMLCanvasElement) => {
      const t = new OffscreenCanvas(W, H);
      t.getContext("2d")!.drawImage(c, 0, 0);
      return t.getContext("2d")!.getImageData(0, 0, W, H).data;
    };
    const smooth = new OffscreenCanvas(W, H);
    const sm = smooth.getContext("2d")!;
    sm.imageSmoothingQuality = "low"; // bilinear: what the page does without upscaling
    sm.drawImage(small, 0, 0, W, H);

    const pass = new PicturePass(new OffscreenCanvas(16, 16));
    const out = pass.render(small, W / 2, H / 2, { ...DEFAULT_PICTURE, enhance: "fsr" }, { w: W, h: H });

    const ref = pixels(orig);
    const psnr = (d: Uint8ClampedArray) => {
      let se = 0;
      let n = 0;
      // Away from the border (both treat edges differently).
      for (let y = 4; y < H - 4; y++)
        for (let x = 4; x < W - 4; x++)
          for (let k = 0; k < 3; k++) {
            const i = (y * W + x) * 4 + k;
            se += (d[i] - ref[i]) ** 2;
            n++;
          }
      return 10 * Math.log10((255 * 255) / (se / n));
    };
    const edges = (d: Uint8ClampedArray) => {
      let e = 0;
      for (let y = 1; y < H; y++)
        for (let x = 1; x < W; x++) {
          const i = (y * W + x) * 4 + 1;
          e += Math.abs(d[i] - d[i - 4]) + Math.abs(d[i] - d[i - W * 4]);
        }
      return e;
    };
    const fsr = pixels(pass.canvas as OffscreenCanvas);
    const smoothPx = pixels(smooth);
    return {
      out,
      psnrSmooth: psnr(smoothPx),
      psnrFsr: psnr(fsr),
      edgesRef: edges(ref),
      edgesSmooth: edges(smoothPx),
      edgesFsr: edges(fsr),
      corner: Array.from(fsr.slice(4 * (4 * W + 4), 4 * (4 * W + 4) + 3)),
    };
  });
  console.log(JSON.stringify(r));
  expect(r.out).toEqual({ w: 640, h: 360 });
  // The right way up: the red marker is still top-left.
  expect(r.corner[0]).toBeGreaterThan(150);
  expect(r.corner[1]).toBeLessThan(90);
  // Closer to the original than smooth scaling, and crisper (closer to the original's edges).
  expect(r.psnrFsr).toBeGreaterThan(r.psnrSmooth);
  expect(r.edgesFsr).toBeGreaterThan(r.edgesSmooth);
  expect(r.edgesFsr).toBeLessThan(r.edgesRef * 1.15);
});

// Smart (lib/rpNetwork.ts): the network's shaders build here, its picture is the right way up and
// closer to the original than FSR 1's, also from a frame's YUV planes and at a size that is not
// twice the picture; Compare leaves the left as it came; dark, soft slopes lose their steps while
// text beside them stays.
test("Smart upscaling comes closer to the original than FSR 1, at any size", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const r = await page.evaluate(async () => {
    const { PicturePass, DEFAULT_PICTURE, planeLayout } = await import("/src/lib/rpPicture.ts");
    const { smartNetworks } = await import("/src/lib/rpNetwork.ts");
    const W = 640;
    const H = 360;
    const orig = new OffscreenCanvas(W, H);
    const g = orig.getContext("2d")!;
    g.fillStyle = "#26344f";
    g.fillRect(0, 0, W, H);
    g.fillStyle = "#f2f2f2";
    g.font = "bold 34px sans-serif";
    g.fillText("PS5 Remote Play", 30, 60);
    g.font = "18px sans-serif";
    g.fillText("The quick brown fox jumps over the lazy dog", 30, 100);
    g.strokeStyle = "#ffe14d";
    g.lineWidth = 3;
    for (let i = 0; i < 9; i++) {
      g.beginPath();
      g.moveTo(30 + i * 22, 340);
      g.lineTo(150 + i * 40, 140);
      g.stroke();
    }
    g.fillStyle = "#2ec4b6";
    g.beginPath();
    g.arc(480, 240, 80, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#ff0000";
    g.fillRect(0, 0, 12, 12);
    const scaled = (w: number, h: number) => {
      const c = new OffscreenCanvas(w, h);
      const s = c.getContext("2d")!;
      s.imageSmoothingQuality = "high";
      s.drawImage(orig, 0, 0, w, h);
      return c;
    };
    const px = (c: OffscreenCanvas, w: number, h: number) => {
      const t = new OffscreenCanvas(w, h);
      t.getContext("2d")!.drawImage(c, 0, 0);
      return t.getContext("2d")!.getImageData(0, 0, w, h).data;
    };
    const psnr = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
      let se = 0;
      for (let i = 0; i < a.length; i++) if (i % 4 !== 3) se += (a[i] - b[i]) ** 2;
      return 10 * Math.log10((255 * 255) / (se / ((a.length / 4) * 3)));
    };
    const pass = new PicturePass(new OffscreenCanvas(16, 16));
    pass.setNetwork((await smartNetworks())[0]);
    const small = scaled(W / 2, H / 2);
    const smart = { ...DEFAULT_PICTURE, enhance: "smart" as const };
    const to = { w: W, h: H };
    // FSR 1 draws while the shaders are built.
    pass.render(small, W / 2, H / 2, smart, to);
    const first = pass.drewNet;
    for (let i = 0; i < 400 && pass.netState === "building"; i++) {
      await new Promise((ok) => setTimeout(ok, 50));
      pass.render(small, W / 2, H / 2, smart, to);
    }
    const state = `${pass.netState} ${pass.netError}`;
    pass.render(small, W / 2, H / 2, smart, to);
    const ref = px(orig, W, H);
    const net = px(pass.canvas as OffscreenCanvas, W, H);
    pass.render(small, W / 2, H / 2, { ...smart, enhance: "fsr" }, to);
    const fsr = px(pass.canvas as OffscreenCanvas, W, H);

    // 1.5 times: doubled, then made smaller.
    const third = scaled(320, 180);
    pass.render(third, 320, 180, smart, { w: 480, h: 270 });
    const mid = px(pass.canvas as OffscreenCanvas, 480, 270);
    const midRef = px(scaled(480, 270), 480, 270);

    // The same picture as planes (grey only: what matters is which way up it is drawn).
    const { layout, size } = planeLayout("I420", 320, 180);
    const data = new Uint8Array(size).fill(128);
    const s = px(small, 320, 180);
    for (let i = 0; i < 320 * 180; i++) data[i] = 16 + (0.2126 * s[i * 4] + 0.7152 * s[i * 4 + 1] + 0.0722 * s[i * 4 + 2]) * (219 / 255);
    pass.render({ format: "I420", w: 320, h: 180, vis: { x: 0, y: 0, w: 320, h: 180 }, complete: true, data, layout, colorSpace: null }, 320, 180, smart, to, 0.5);
    const grey = px(pass.canvas as OffscreenCanvas, W, H);
    const refGrey = ref.slice();
    for (let i = 0; i < ref.length; i += 4) refGrey[i] = refGrey[i + 1] = refGrey[i + 2] = 0.2126 * ref[i] + 0.7152 * ref[i + 1] + 0.0722 * ref[i + 2];
    const line = Array.from(grey.slice((100 * W + W / 2) * 4, (100 * W + W / 2) * 4 + 3));
    return { first, state, net: psnr(net, ref), fsr: psnr(fsr, ref), mid: psnr(mid, midRef), grey: psnr(grey, refGrey), line, corner: Array.from(net.slice(4 * (4 * W + 4), 4 * (4 * W + 4) + 3)) };
  });
  console.log(JSON.stringify(r));
  expect(r.state.trim()).toBe("ready");
  expect(r.corner[0]).toBeGreaterThan(150);
  expect(r.corner[1]).toBeLessThan(90);
  expect(r.net).toBeGreaterThan(r.fsr);
  expect(r.mid).toBeGreaterThan(24);
  expect(r.grey).toBeGreaterThan(20);
  expect(r.line).toEqual([255, 255, 255]);
});

test("Smooth dark backgrounds takes the steps out of a dark slope and leaves text and light parts", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const r = await page.evaluate(async () => {
    const { PicturePass, DEFAULT_PICTURE } = await import("/src/lib/rpPicture.ts");
    const W = 640;
    const H = 200;
    const src = new OffscreenCanvas(W, H);
    const g = src.getContext("2d")!;
    // Steps 32 wide and one shade apart, as a night sky comes; below it the same in the light.
    for (let x = 0; x < W; x += 32) {
      const v = 16 + x / 32;
      g.fillStyle = `rgb(${v},${v},${v})`;
      g.fillRect(x, 0, 32, 150);
      g.fillStyle = `rgb(${v + 200},${v + 200},${v + 200})`;
      g.fillRect(x, 150, 32, 50);
    }
    g.fillStyle = "#c0c0c0";
    g.fillRect(100, 100, 3, 40);
    const pass = new PicturePass(new OffscreenCanvas(16, 16));
    const draw = (deband: boolean) => {
      pass.render(src, W, H, { ...DEFAULT_PICTURE, deband });
      const t = new OffscreenCanvas(W, H);
      t.getContext("2d")!.drawImage(pass.canvas as OffscreenCanvas, 0, 0);
      return t.getContext("2d")!.getImageData(0, 0, W, H).data;
    };
    const was = draw(false);
    const now = draw(true);
    /** How far the columns' middles are from the straight slope, in shades. */
    const steps = (d: Uint8ClampedArray) => {
      let off = 0;
      for (let x = 160; x < 480; x++) {
        let sum = 0;
        for (let y = 20; y < 90; y++) sum += d[(y * W + x) * 4];
        off += Math.abs(sum / 70 - (16 + (x - 15.5) / 32));
      }
      return off / 320;
    };
    let light = 0;
    for (let i = 155 * W * 4; i < 195 * W * 4; i++) light = Math.max(light, Math.abs(now[i] - was[i]));
    let text = 0;
    for (let y = 105; y < 135; y++) for (let x = 100; x < 103; x++) text = Math.max(text, Math.abs(now[(y * W + x) * 4] - was[(y * W + x) * 4]));
    return { was: steps(was), now: steps(now), light, text };
  });
  console.log(JSON.stringify(r));
  expect(r.now).toBeLessThan(r.was * 0.7);
  expect(r.light).toBe(0);
  expect(r.text).toBe(0);
});
