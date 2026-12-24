// The hero's stage: one small driving game, running at once on every screen in the picture. It is
// drawn once, on a canvas nobody sees, and copied to each screen, so they never differ by a frame.
//
//   <div data-hero-stage>  the stage; pointer and arrow keys on it steer
//     <canvas data-hero-screen>  any number of screens
//     <canvas data-hero-glow>    a tiny copy, blurred by the stylesheet: the light on the wall
//     <button data-hero-pause data-pause data-play>  its two labels
//
// Colours come from the stylesheet (--game-*), so another site can use this file with its own.
// It stands still for a visitor who asked for less motion, until they press Play, and stops while
// it is off the screen or the tab is hidden.
(() => {
  const stage = document.querySelector("[data-hero-stage]");
  if (!stage) return;
  const W = 960;
  const H = 540;
  const art = document.createElement("canvas");
  art.width = W;
  art.height = H;
  const g = art.getContext("2d", { alpha: false });
  const screens = [...stage.querySelectorAll("[data-hero-screen]")].map((c) => [c, c.getContext("2d", { alpha: false })]);
  const glow = stage.querySelector("[data-hero-glow]");
  const glowCtx = glow?.getContext("2d", { alpha: false });
  const css = getComputedStyle(stage);
  const ink = (name) => css.getPropertyValue(`--game-${name}`).trim();
  const C = Object.fromEntries(
    ["night", "dusk", "haze", "sun", "sun-low", "city", "window", "ground", "road", "line", "edge", "car", "car-low", "light", "coin"].map((n) => [n, ink(n)]),
  );

  // ── The world ────────────────────────────────────────────────────────────
  const HORIZON = 250;
  const DEPTH = 46; // road segments drawn
  let far = 0; // how far the car has come, in segments
  let x = 0; // the car across the road: -1 left edge, 1 right edge
  let vx = 0;
  let steer = null; // where the visitor wants the car (-1..1), null while it drives itself
  let coins = 0;
  let pulse = 0; // light of a coin just picked up, 1 fading to 0
  const taken = new Set();

  /** The road's bend at segment `n`, and the coin standing there, if any: the same on every visit. */
  const bend = (n) => Math.sin(n / 61) * 1.5 + Math.sin(n / 23) * 0.7;
  const coinAt = (n) => (n % 9 === 0 && n > 12 ? Math.sin(n * 1.7) * 0.72 : null);

  const towers = Array.from({ length: 34 }, (_, i) => {
    const r = (k) => Math.abs(Math.sin(i * 12.9898 + k * 78.233) * 43758.5453) % 1;
    return { at: i * 58 + r(1) * 22, w: 26 + r(2) * 34, h: 26 + r(3) ** 2 * 96, lit: r(4) };
  });
  const stars = Array.from({ length: 70 }, (_, i) => [((i * 197) % W) + ((i * 7) % 5), (i * 89) % 170, ((i * 31) % 10) / 10]);

  function sky(turn) {
    const s = g.createLinearGradient(0, 0, 0, HORIZON);
    s.addColorStop(0, C.night);
    s.addColorStop(0.55, C.dusk);
    s.addColorStop(1, C.haze);
    g.fillStyle = s;
    g.fillRect(0, 0, W, HORIZON);
    g.fillStyle = "#fff";
    for (const [sx, sy, a] of stars) {
      g.globalAlpha = 0.15 + a * 0.55;
      g.fillRect((((sx - turn * 0.15) % W) + W) % W, sy, 1.6, 1.6);
    }
    g.globalAlpha = 1;
    // The sun, cut by bands that thicken towards the horizon.
    const cx = W / 2 - turn * 0.25;
    const R = 122;
    const cy = HORIZON - 52;
    const sun = g.createLinearGradient(0, cy - R, 0, cy + 60);
    sun.addColorStop(0, C.sun);
    sun.addColorStop(1, C["sun-low"]);
    g.save();
    g.beginPath();
    g.rect(0, 0, W, HORIZON);
    g.clip();
    g.beginPath();
    for (let y = cy - R; y < HORIZON; ) {
      const t = (y - (cy - R)) / (HORIZON - cy + R);
      const solid = 34 - t * 27;
      g.rect(cx - R, y, R * 2, Math.max(4, solid));
      y += Math.max(4, solid) + Math.max(0, (t - 0.3) * 13);
    }
    g.clip();
    g.fillStyle = sun;
    g.beginPath();
    g.arc(cx, cy, R, 0, 7);
    g.fill();
    g.restore();
    // The city in front of it.
    const span = towers.length * 58;
    for (const t of towers) {
      const tx = ((((t.at - turn) % span) + span) % span) - 60;
      if (tx > W) continue;
      g.fillStyle = C.city;
      g.fillRect(tx, HORIZON - t.h, t.w, t.h);
      g.fillStyle = C.window;
      for (let wy = HORIZON - t.h + 7, k = 0; wy < HORIZON - 6; wy += 9)
        for (let wx = tx + 5; wx < tx + t.w - 5; wx += 8, k++) if ((k * 7 + Math.floor(t.lit * 13)) % 5 === 0) g.fillRect(wx, wy, 3, 4);
    }
  }

  /** Screen place of a point `d` segments ahead: [centre x, y, half the road's width]. */
  function project(d, sway) {
    const k = 1 / (0.42 + d * 0.2);
    const y = HORIZON + (H - HORIZON) * Math.min(1.3, k * 0.52);
    const half = 560 * k * 0.62;
    return [W / 2 + sway * d * d * 0.42 - x * half * 0.62, y, half];
  }

  function draw() {
    const base = Math.floor(far);
    const part = far - base;
    const turn = [...Array(6).keys()].reduce((a, i) => a + bend(base + i * 8), 0) * 9 + far * 0.9;
    sky(turn);
    g.fillStyle = C.ground;
    g.fillRect(0, HORIZON, W, H - HORIZON);
    const sway = (d) => bend(far + d * 0.6);
    // From the horizon to the car, so near things cover far ones.
    for (let i = DEPTH; i >= 0; i--) {
      const d0 = Math.max(0, i - part);
      const d1 = i + 1 - part;
      const [ax, ay, ah] = project(d0, sway(d0));
      const [bx, by, bh] = project(d1, sway(d1));
      const odd = (base + i) % 4 < 2;
      const strip = (from, to, colour, alpha = 1) => {
        g.globalAlpha = alpha;
        g.fillStyle = colour;
        g.beginPath();
        g.moveTo(ax + ah * from, ay);
        g.lineTo(ax + ah * to, ay);
        g.lineTo(bx + bh * to, by);
        g.lineTo(bx + bh * from, by);
        g.fill();
      };
      const near = 1 - i / DEPTH;
      if ((base + i) % 3 === 0) strip(-9, 9, C.edge, 0.1 + near * 0.12);
      strip(-1, 1, C.road);
      strip(-1.06, -0.98, odd ? C.edge : C.line, 0.35 + near * 0.65);
      strip(0.98, 1.06, odd ? C.edge : C.line, 0.35 + near * 0.65);
      if (odd) {
        strip(-0.35, -0.32, C.line, near);
        strip(0.32, 0.35, C.line, near);
      }
      g.globalAlpha = 1;
      const coin = coinAt(base + i);
      if (coin !== null && i > 0 && !taken.has(base + i)) {
        const r = ah * 0.06;
        const cy = ay - r * 2.1;
        const cx = ax + ah * coin;
        const squash = Math.abs(Math.cos(far * 0.35 + i));
        const halo = g.createRadialGradient(cx, cy, r * 0.4, cx, cy, r * 2.4);
        halo.addColorStop(0, C.coin);
        halo.addColorStop(1, "transparent");
        g.globalAlpha = 0.4;
        g.fillStyle = halo;
        g.fillRect(cx - r * 2.4, cy - r * 2.4, r * 4.8, r * 4.8);
        g.globalAlpha = Math.min(1, near * 2);
        g.fillStyle = C.coin;
        g.beginPath();
        g.ellipse(cx, cy, r * (0.35 + squash * 0.65), r, 0, 0, 7);
        g.fill();
      }
    }
    car();
    hud();
  }

  function car() {
    const cx = W / 2 + x * 150;
    const cy = H - 34;
    g.save();
    g.translate(cx, cy);
    // The light it throws on the road.
    const l = g.createRadialGradient(0, 6, 10, 0, 6, 190);
    l.addColorStop(0, C.light);
    l.addColorStop(1, "transparent");
    g.globalAlpha = 0.34 + pulse * 0.4;
    g.fillStyle = l;
    g.fillRect(-200, -90, 400, 130);
    g.globalAlpha = 1;
    g.rotate(vx * 0.32);
    const poly = (colour, ...pts) => {
      g.fillStyle = colour;
      g.beginPath();
      pts.forEach(([px, py], i) => (i ? g.lineTo(px, py) : g.moveTo(px, py)));
      g.fill();
    };
    poly("#0a0716", [-84, 8], [84, 8], [78, 24], [-78, 24]);
    poly(C["car-low"], [-88, -30], [88, -30], [92, 4], [80, 14], [-80, 14], [-92, 4]);
    poly(C.car, [-70, -34], [-46, -70], [46, -70], [70, -34], [88, -28], [-88, -28]);
    poly("#120a26", [-54, -36], [-38, -63], [38, -63], [54, -36]);
    g.fillStyle = C.haze;
    g.globalAlpha = 0.5;
    g.fillRect(-34, -60, 26, 3);
    g.globalAlpha = 1;
    poly("#0a0716", [-94, -40], [94, -40], [96, -33], [-96, -33]);
    g.fillStyle = C.light;
    g.fillRect(-80, -20, 46, 9);
    g.fillRect(34, -20, 46, 9);
    g.restore();
  }

  function hud() {
    g.font = "600 26px Unbounded, system-ui, sans-serif";
    g.textAlign = "right";
    g.textBaseline = "top";
    g.fillStyle = C.coin;
    g.beginPath();
    g.arc(W - 40, 39, 9 + pulse * 5, 0, 7);
    g.fill();
    g.fillStyle = "#fff";
    g.fillText(String(coins), W - 60, 26);
  }

  function show() {
    for (const [c, ctx] of screens) ctx.drawImage(art, 0, 0, c.width, c.height);
    // The light on the wall is blurred by the browser each time it changes: now and then is enough.
    if (turnOfGlow++ % 8 === 0) glowCtx?.drawImage(art, 0, 0, glow.width, glow.height);
  }
  let turnOfGlow = 0;

  function step(dt) {
    const speed = 13;
    const before = Math.floor(far + 1);
    far += speed * dt;
    // By itself it heads for the next coin; the visitor's hand comes first.
    let to = steer;
    if (to === null) {
      to = 0;
      for (let n = Math.ceil(far + 1); n < far + 12; n++) if (coinAt(n) !== null && !taken.has(n)) { to = coinAt(n); break; }
    }
    const pull = Math.max(-1, Math.min(1, to - x));
    vx += (pull * 0.5 - vx) * Math.min(1, dt * 7);
    x = Math.max(-0.92, Math.min(0.92, x + vx * dt * 4.4));
    pulse = Math.max(0, pulse - dt * 1.8);
    for (let n = before; n <= Math.floor(far + 1); n++) {
      const c = coinAt(n);
      if (c !== null && !taken.has(n) && Math.abs(c - x) < 0.26) {
        taken.add(n);
        coins++;
        pulse = 1;
      }
    }
    // The way behind is forgotten; the numbers stay small.
    if (taken.size > 200) for (const n of taken) if (n < far - 20) taken.delete(n);
  }

  // ── Running ──────────────────────────────────────────────────────────────
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  let wanted = !calm.matches;
  let seen = false;
  let frame = 0;
  let last = 0;
  function tick(now) {
    step(Math.min(0.05, (now - last) / 1000));
    last = now;
    draw();
    show();
    frame = requestAnimationFrame(tick);
  }
  function update() {
    const run = wanted && seen && !document.hidden;
    if (run && !frame) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    } else if (!run && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  }
  new IntersectionObserver(([e]) => {
    seen = e.isIntersecting;
    update();
  }).observe(stage);
  document.addEventListener("visibilitychange", update);

  const button = stage.querySelector("[data-hero-pause]");
  const label = () => {
    if (!button) return;
    // One label at a time; site/app.js puts the page's language into both.
    button.dataset.state = wanted ? "running" : "still";
  };
  button?.addEventListener("click", () => {
    wanted = !wanted;
    label();
    update();
  });
  calm.addEventListener("change", () => {
    wanted = !calm.matches;
    label();
    update();
  });
  label();

  // ── Steering ─────────────────────────────────────────────────────────────
  let rest = 0;
  const hand = (to) => {
    steer = to === null ? null : Math.max(-0.92, Math.min(0.92, to));
    clearTimeout(rest);
  };
  stage.addEventListener("pointermove", (e) => {
    if (e.target.closest("button")) return;
    const r = stage.getBoundingClientRect();
    hand(((e.clientX - r.left) / r.width) * 2.6 - 1.3);
  });
  stage.addEventListener("pointerleave", () => hand(null));
  stage.addEventListener("pointerup", (e) => e.pointerType !== "mouse" && hand(null));
  stage.addEventListener("pointercancel", () => hand(null));
  stage.addEventListener("keydown", (e) => {
    const by = { ArrowLeft: -0.5, ArrowRight: 0.5 }[e.key];
    if (!by) return;
    e.preventDefault();
    hand(x + by);
    rest = setTimeout(() => hand(null), 900);
  });

  // The laptop shows the app's own Play screen: the game goes where its picture is there.
  const inApp = stage.querySelector("[data-hero-in-app]");
  const place = (at) => {
    if (!at) return;
    [inApp.style.left, inApp.style.top, inApp.style.width, inApp.style.height] = at.map((n) => `${n}%`);
    inApp.style.clipPath = `inset(0 0 ${at[4] ?? 0}% 0)`;
    inApp.hidden = false;
  };
  if (inApp)
    fetch("assets/shots/play-at.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((all) => place(all?.[document.documentElement.lang] ?? null))
      .catch(() => {});

  far = 30;
  step(0);
  draw();
  show();
  document.fonts?.ready.then(() => {
    if (!frame) {
      draw();
      show();
    }
  });
})();
