// The heart of stars on the page that thanks the supporters: one star for everyone who gave
// something, and their names in its middle, one after the other.
//
// Shared by PhantomPtr's projects, so it stands alone: no framework, no other file but
// thanksSky.css beside it. site/ has the same two files (scripts/supporters.test.mjs holds them
// together). The names themselves are the page's own text; this is only the picture of them.

/* global document, setTimeout, clearTimeout, IntersectionObserver */

const SVG = "http://www.w3.org/2000/svg";
/** The rings the stars stand on, outermost first; the middle stays free for a name. */
const RINGS = [1, 0.87, 0.74];
const SHOW_MS = 2600;
const FIRST_MS = 3200;

/** The heart's edge at `t` (0 to 2π), about 32 wide, its middle near 0/0. */
function edge(t) {
  const x = 16 * Math.sin(t) ** 3;
  const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
  return [x, -y - 2.5];
}

/** `n` points on the edge, the same way apart from each other. */
function around(n, turn) {
  const STEPS = 720;
  const pts = Array.from({ length: STEPS + 1 }, (_, i) => edge((i / STEPS) * 2 * Math.PI));
  const far = [0];
  for (let i = 1; i <= STEPS; i++) far.push(far[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const out = [];
  let at = 1;
  for (let k = 0; k < n; k++) {
    const want = ((k + turn) / n) * far[STEPS];
    while (at < STEPS && far[at] < want) at++;
    const part = (want - far[at - 1]) / (far[at] - far[at - 1] || 1);
    out.push([pts[at - 1][0] + (pts[at][0] - pts[at - 1][0]) * part, pts[at - 1][1] + (pts[at][1] - pts[at - 1][1]) * part]);
  }
  return out;
}

/** The same "random" number between 0 and 1 for the same `i` and `salt`: the sky looks the same
 *  on every visit. */
function chance(i, salt) {
  const x = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/** Stars too near each other move apart, so the notch and the tip of the heart are not crowded. */
function spread(places) {
  // Room for one star, less when there are many.
  const room = Math.min(2.1, 21 / Math.sqrt(places.length || 1));
  for (let round = 0; round < 30; round++)
    for (let a = 0; a < places.length; a++)
      for (let b = a + 1; b < places.length; b++) {
        const dx = places[b].x - places[a].x;
        const dy = places[b].y - places[a].y;
        const d = Math.hypot(dx, dy) || 0.01;
        if (d >= room) continue;
        const push = ((room - d) / d) * 0.25;
        places[a].x -= dx * push;
        places[a].y -= dy * push;
        places[b].x += dx * push;
        places[b].y += dy * push;
      }
}

/** Where `n` stars stand, in the order of the people. All are the same size, and neighbours in the
 *  list are not neighbours in the sky: nobody can read from it who gave more. */
export function starsOf(n) {
  const all = RINGS.reduce((a, b) => a + b, 0);
  const places = [];
  RINGS.forEach((size, ring) => {
    const last = ring === RINGS.length - 1;
    const count = last ? n - places.length : Math.min(n - places.length, Math.round((n * size) / all));
    for (const [x, y] of around(Math.max(count, 0), ring / 2)) {
      const k = places.length;
      places.push({ x: x * size + (chance(k, 1) - 0.5) * 0.6, y: y * size + (chance(k, 2) - 0.5) * 0.6, tone: Math.floor(chance(k, 4) * 3) });
    }
  });
  spread(places);
  return places.map((p, i) => ({ p, by: chance(i, 5) })).sort((a, b) => a.by - b.by).map((x) => x.p);
}

/** Fine lines from each star to its two nearest, as on a map of the sky. */
function linesOf(stars) {
  const seen = new Set();
  let d = "";
  stars.forEach((s, i) => {
    const near = stars
      .map((o, k) => ({ k, far: Math.hypot(o.x - s.x, o.y - s.y) }))
      .filter((o) => o.k !== i && o.far < 4.5)
      .sort((a, b) => a.far - b.far)
      .slice(0, 2);
    for (const { k } of near) {
      const key = i < k ? `${i}-${k}` : `${k}-${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      d += `M${s.x.toFixed(2)} ${s.y.toFixed(2)}L${stars[k].x.toFixed(2)} ${stars[k].y.toFixed(2)}`;
    }
  });
  return d;
}

/** What is long gets smaller, so it stays clear of the stars. */
function fit(el) {
  el.style.fontSize = `${Math.max(0.6, Math.min(1, 12 / [...el.textContent].length)).toFixed(2)}em`;
}

let drawn = 0;

function make(name, attrs) {
  const el = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/**
 * Draws the heart into `host`. The first stars are those of `names`, the rest (`anonymous`) shine
 * without one. `still`: nothing moves by itself. `rest` is what the middle says before the first
 * name, and always while `still`.
 *
 * Returns `light(i)`: shows the star and name `i`, or goes on by itself with null; `pause(on)`; and
 * `end()`.
 */
export function drawStarHeart(host, { names, anonymous = 0, rest = "", still = false }) {
  const stars = starsOf(names.length + anonymous);
  const svg = make("svg", { viewBox: "-20 -17.5 40 36", class: "star-heart-sky", "aria-hidden": "true" });
  const id = `star-heart-${++drawn}`;
  const defs = make("defs", {});
  for (const tone of [0, 1, 2]) {
    const g = make("radialGradient", { id: `${id}-${tone}` });
    for (const [offset, part] of [["0", "core"], ["0.15", "core"], ["0.23", "glow"], ["0.5", "far"], ["1", "edge"]])
      g.append(make("stop", { offset, class: `${part} tone-${tone}` }));
    defs.append(g);
  }
  svg.append(defs);
  // Dust behind it, so the heart stands in a sky and not on a plain colour.
  for (let i = 0; i < 70; i++)
    svg.append(make("circle", { cx: (chance(i, 6) - 0.5) * 78, cy: (chance(i, 7) - 0.5) * 36, r: 0.04 + chance(i, 8) * 0.06, class: "dust" }));
  svg.append(make("path", { d: linesOf(stars), class: "lines" }));
  stars.forEach((s, i) => {
    const el = make("circle", { cx: s.x.toFixed(2), cy: s.y.toFixed(2), r: 1.25, class: "star", fill: `url(#${id}-${s.tone})` });
    // Each comes in from further out, once.
    el.style.setProperty("--from-x", `${(s.x * 0.9 + (chance(i, 9) - 0.5) * 14).toFixed(1)}px`);
    el.style.setProperty("--from-y", `${(s.y * 0.9 + (chance(i, 10) - 0.5) * 14).toFixed(1)}px`);
    el.style.setProperty("--wait", `${Math.round(chance(i, 11) * 500)}ms`);
    svg.append(el);
  });
  const glow = make("g", { class: "lit" });
  glow.append(make("circle", { r: 5, class: "halo", fill: `url(#${id}-2)` }), make("path", { d: "M0-2.8Q.14-.14 2.8 0 .14.14 0 2.8-.14.14-2.8 0-.14-.14 0-2.8z", class: "spark" }));
  svg.append(glow);
  const middle = document.createElement("p");
  middle.className = "star-heart-name";
  middle.setAttribute("aria-hidden", "true");
  const said = document.createElement("span");
  said.dir = "auto";
  said.textContent = rest;
  fit(said);
  middle.append(said);
  host.replaceChildren(svg, middle);
  host.classList.toggle("is-still", still);

  const show = (i) => {
    const s = stars[i];
    glow.setAttribute("transform", `translate(${s.x.toFixed(2)} ${s.y.toFixed(2)})`);
    glow.classList.add("on");
    const next = said.cloneNode();
    next.textContent = names[i];
    fit(next);
    middle.replaceChildren(next);
  };
  const quiet = () => {
    glow.classList.remove("on");
    const next = said.cloneNode();
    next.textContent = rest;
    fit(next);
    middle.replaceChildren(next);
  };

  let timer = 0;
  let seen = true;
  let paused = false;
  let held = false;
  // Another start on every visit, then everyone in turn: nobody is always the last.
  let turn = Math.floor(Math.random() * Math.max(names.length, 1));
  const go = (wait) => {
    clearTimeout(timer);
    if (still || paused || held || !seen || document.hidden || names.length === 0) return;
    timer = setTimeout(() => {
      show(turn);
      turn = (turn + 1) % names.length;
      go(SHOW_MS);
    }, wait);
  };
  const watch = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((e) => {
    seen = e[e.length - 1].isIntersecting;
    go(SHOW_MS);
  });
  const onHidden = () => go(SHOW_MS);
  watch?.observe(host);
  document.addEventListener("visibilitychange", onHidden);
  go(FIRST_MS);

  return {
    light(i) {
      held = i !== null;
      clearTimeout(timer);
      if (i !== null) show(i);
      else if (still) quiet();
      else go(SHOW_MS);
    },
    pause(on) {
      paused = on;
      go(SHOW_MS / 4);
    },
    end() {
      clearTimeout(timer);
      watch?.disconnect();
      document.removeEventListener("visibilitychange", onHidden);
      host.replaceChildren();
    },
  };
}
