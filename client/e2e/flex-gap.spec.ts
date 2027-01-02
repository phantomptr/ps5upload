// lib/flexGap.ts stands in for `gap` in flex layouts on iOS before 14.5. Each layout here is laid
// out twice, with the browser's own gap and with the stand-in's margins (the browser told "no gap",
// the module told the gap), and every item must end up in the same place.
import { expect, test } from "@playwright/test";

const LAYOUTS: Record<string, string> = {
  row: `<div class="gap-2" style="display:flex"><i></i><i></i><i></i></div>`,
  column: `<div class="gap-2" style="display:flex;flex-direction:column"><i></i><i></i></div>`,
  reverse: `<div class="gap-2" style="display:flex;flex-direction:row-reverse"><i></i><i></i></div>`,
  rtl: `<div class="gap-2" style="display:flex" dir="rtl"><i></i><i></i></div>`,
  text: `<div class="gap-2" style="display:inline-flex"><i></i>Play<i></i></div>`,
  wrapped: `<div class="gap-2" style="display:flex;flex-wrap:wrap;width:90px"><i></i><i></i><i></i><i></i></div><i></i>`,
  "one line that may wrap": `<div class="gap-2" style="display:flex;flex-wrap:wrap"><i></i><i></i></div><i></i>`,
  "a card that may wrap": `<div class="gap-2" style="display:flex;flex-wrap:wrap;border:1px solid;padding:6px;width:90px" data-box><i></i><i></i><i></i><i></i></div><i></i>`,
  "lines pushed to the end": `<div style="width:95px;padding:0 10px"><div class="gap-2" style="display:flex;flex-wrap:wrap;justify-content:flex-end"><i></i><i></i><i></i><i></i></div><i></i></div>`,
  "lines pushed to the end, right to left": `<div style="width:95px;padding:0 10px" dir="rtl"><div class="gap-2" style="display:flex;flex-wrap:wrap;justify-content:flex-end"><i></i><i></i><i></i><i></i></div></div>`,
  "a divider in a scrolling list": `<div style="width:80px;overflow-y:auto" data-scroll><div class="gap-2" style="display:flex;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid" data-box><i></i><i></i><i></i><i></i></div><div class="gap-2" style="display:flex;flex-wrap:wrap;padding:4px 0;justify-content:space-between"><i></i><i></i></div></div>`,
  "a full line first in a card": `<div style="width:87px"><div class="gap-2" style="display:flex;flex-wrap:wrap;padding:6px"><i style="flex:0 1 100%"></i><i></i><i></i></div></div>`,
  "text in pieces": `<div class="gap-2" style="display:flex;flex-wrap:wrap">some<!-- --> text</div><i></i>`,
  nested: `<div class="gap-2" style="display:flex;flex-direction:column"><i></i><div class="gap-2" style="display:flex;flex-wrap:wrap"><i></i><i></i></div><i></i></div>`,
  "own margins": `<div class="gap-2" style="display:flex"><i></i><i style="margin-left:5px"></i><i class="ml-auto" style="margin-left:auto"></i></div>`,
  contents: `<div class="gap-2" style="display:flex"><i></i><div style="display:contents"><i></i>text<i></i></div><i></i></div>`,
  "pushed by a rule": `<div class="gap-2" style="display:flex"><i></i><i class="push"></i></div>`,
  "pushed without room": `<div class="gap-2" style="display:flex;width:40px"><i></i><i class="push"></i></div>`,
  "pushed, right to left": `<div class="gap-2" style="display:flex" dir="rtl"><i></i><i class="push"></i></div>`,
  "a percentage": `<div class="gap-2" style="display:flex"><i></i><i style="margin-left:10%"></i></div>`,
  "with transitions": `<div class="gap-2 slow" style="display:flex"><i class="slow"></i><i class="slow"></i><i class="slow" style="transition-delay:1ms"></i></div>`,
  "out of the flow": `<div class="gap-2" style="display:flex;position:relative"><i style="position:absolute"></i><i></i><i style="display:none"></i><i></i></div>`,
};

test("the margins put every item where gap would", async ({ page }) => {
  await page.goto("/theme-boot.js");
  const got = await page.evaluate(async (layouts) => {
    document.head.innerHTML = `<style>*{box-sizing:border-box}i{display:block;flex:none;width:20px;height:10px}.gap-2{gap:0}.real .gap-2{gap:8px 6px}.push{margin-inline-start:auto}.slow{transition:all 5s}</style>`;
    const real = window.getComputedStyle.bind(window);
    window.getComputedStyle = ((el: Element) =>
      new Proxy(real(el), {
        get(t, k) {
          if (k === "rowGap") return el.classList.contains("gap-2") ? "8px" : "normal";
          if (k === "columnGap") return el.classList.contains("gap-2") ? "6px" : "normal";
          return Reflect.get(t, k);
        },
      })) as typeof window.getComputedStyle;
    // @ts-expect-error served by the dev server
    const { installFlexGap } = await import("/src/lib/flexGap.ts");
    const places = (box: HTMLElement) =>
      [...box.querySelectorAll("i,[data-box]")].map((i) => {
        const r = i.getBoundingClientRect();
        return [Math.round(r.x), Math.round(r.y), r.width, r.height].join(" ");
      }).concat([...box.querySelectorAll("[data-scroll]")].map((e) => `scrolls ${e.scrollWidth - e.clientWidth}`));
    const out: Record<string, { gap: string[]; margins: string[]; later: string[]; again: string[]; shown: string[] }> = {};
    for (const [name, html] of Object.entries(layouts)) {
      document.body.innerHTML = `<div id="box" class="real" style="width:300px">${html}</div>`;
      const box = document.getElementById("box")!;
      const gap = places(box);
      box.className = "";
      const stop = installFlexGap();
      const margins = places(box);
      // The same content arriving after the module started, then a resize: nothing adds up.
      box.innerHTML = html;
      await new Promise((r) => setTimeout(r, 0));
      const later = places(box);
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
      const again = places(box);
      // Worked out while hidden, then shown.
      box.style.display = "none";
      await new Promise((r) => setTimeout(r, 0));
      window.dispatchEvent(new Event("resize"));
      box.style.display = "";
      await new Promise((r) => setTimeout(r, 0));
      out[name] = { gap, margins, later, again, shown: places(box) };
      stop();
    }
    return out;
  }, LAYOUTS);
  for (const [name, r] of Object.entries(got)) {
    expect.soft(r.margins, name).toEqual(r.gap);
    expect.soft(r.later, `${name}, added later`).toEqual(r.gap);
    expect.soft(r.again, `${name}, after a resize`).toEqual(r.gap);
    expect.soft(r.shown, `${name}, shown again`).toEqual(r.gap);
  }
});

test("a gap class that goes takes its margins along, and a browser with gap is left alone", async ({ page }) => {
  await page.goto("/theme-boot.js");
  const r = await page.evaluate(async () => {
    document.head.innerHTML = `<style>.gap-2{display:flex;gap:6px}</style>`;
    document.body.innerHTML = `<div id="c" class="gap-2"><b></b><b></b></div>`;
    // @ts-expect-error served by the dev server
    const { installFlexGap } = await import("/src/lib/flexGap.ts");
    // @ts-expect-error served by the dev server
    const { hasFlexGap } = await import("/src/lib/polyfills.ts");
    const stop = installFlexGap();
    const last = document.querySelector<HTMLElement>("b:last-child")!;
    const before = last.style.marginLeft;
    document.getElementById("c")!.className = "";
    await new Promise((done) => setTimeout(done, 0));
    stop();
    return { before, after: last.style.marginLeft, native: hasFlexGap() };
  });
  expect(r).toEqual({ before: "6px", after: "", native: true });
});

test("the margins follow the page's direction and text size, rows inside boxless parents, and a shadow root", async ({ page }) => {
  await page.goto("/theme-boot.js");
  const r = await page.evaluate(async () => {
    const css = `.row{display:flex;gap:1rem}`;
    document.head.innerHTML = `<style>${css}</style>`;
    document.documentElement.style.fontSize = "10px";
    document.body.innerHTML = `<div class="row"><b></b><b id="b"></b><div id="in" style="display:contents"></div></div>
      <div style="display:flex;gap:7px"><b></b><b id="inline"></b></div><div id="host"></div>`;
    const shadow = document.getElementById("host")!.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${css}</style><div class="row"><b></b><b></b></div>`;
    // @ts-expect-error served by the dev server
    const { installFlexGap } = await import("/src/lib/flexGap.ts");
    const stops = [installFlexGap(), installFlexGap(shadow)];
    const settle = () => new Promise((done) => setTimeout(done, 0));
    const b = document.getElementById("b")!;
    const sides = (el: HTMLElement) => `${el.style.marginLeft}|${el.style.marginRight}`;
    const out: Record<string, string> = {
      start: sides(b),
      inline: sides(document.getElementById("inline")!),
      shadow: sides(shadow.querySelector<HTMLElement>("b:last-child")!),
    };
    // The next slide: a child of the shadow root itself.
    const next = document.createElement("div");
    next.className = "row";
    next.innerHTML = "<b></b><b></b>";
    shadow.querySelector(".row")!.replaceWith(next);
    await settle();
    out.slide = sides(next.lastElementChild as HTMLElement);
    document.getElementById("in")!.innerHTML = "<b></b>";
    await settle();
    out.boxless = sides(document.querySelector<HTMLElement>("#in b")!);
    // Boxless no more: a row of its own, which grows.
    const row = document.getElementById("in")!;
    row.className = "row";
    row.style.display = "";
    row.append(document.createElement("b"));
    await settle();
    row.append(document.createElement("b"));
    await settle();
    out.boxed = sides(row.lastElementChild as HTMLElement);
    document.documentElement.dir = "rtl";
    await settle();
    out.rtl = sides(b);
    document.documentElement.style.fontSize = "20px";
    await settle();
    out.larger = sides(b);
    // Only the margins stay out of a transition.
    b.style.transition = "all 5s";
    window.dispatchEvent(new Event("resize"));
    await settle();
    b.style.opacity = "0";
    out.moving = b.getAnimations().map((a) => (a as CSSTransition).transitionProperty).join();
    for (const stop of stops) stop();
    return out;
  });
  expect(r).toEqual({ start: "10px|", inline: "7px|", shadow: "10px|", slide: "10px|", boxless: "10px|", boxed: "10px|", rtl: "|10px", larger: "|20px", moving: "opacity" });
});

test("a stylesheet that loads after the start counts too", async ({ page }) => {
  await page.goto("/theme-boot.js");
  const margins = await page.evaluate(async () => {
    document.body.innerHTML = `<div class="late"><b></b><b id="b"></b></div>`;
    // @ts-expect-error served by the dev server
    const { installFlexGap } = await import("/src/lib/flexGap.ts");
    const stop = installFlexGap();
    const b = document.getElementById("b")!;
    const before = b.style.marginLeft;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = URL.createObjectURL(new Blob([".late{display:flex;gap:9px}"], { type: "text/css" }));
    await new Promise((done) => {
      link.onload = done;
      document.head.append(link);
    });
    await new Promise((done) => setTimeout(done, 0));
    stop();
    return [before, b.style.marginLeft];
  });
  expect(margins).toEqual(["", "9px"]);
});
