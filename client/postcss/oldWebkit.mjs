// Fallbacks for the old WebKit in macOS Big Sur (Safari 14 / early 15).
//
// The desktop app renders in the system WKWebView, which on Big Sur can be Safari 14.0. The
// built stylesheet uses three things that WebKit doesn't know, and the minifier adds no
// fallback for them (it even drops the hand-written `height:100%` before `height:100dvh`):
//
//   * dynamic viewport units (`100dvh`, Safari 15.4): `html, body, #root` lost their height,
//     so the app shell grew to its content and nothing could scroll;
//   * `padding-inline` / `margin-inline` / `padding-block` / `margin-block` (Safari 14.1):
//     every px-*, mx-auto, py-* … did nothing, so rows sat flush against the left edge;
//   * the `inset`, `inset-inline` and `inset-block` shorthands (Safari 14.1);
//   * the `translate`, `rotate` and `scale` properties (Safari 14.1), which Tailwind writes for
//     translate-*, rotate-* and scale-*: switches never moved, centred icons sat too low;
//   * `aspect-ratio` (Safari 15): a box with nothing else to give it a height collapsed.
//
// The last two have no older declaration to put first, so they get a rule of their own behind
// `@supports not`, which an engine that knows the property skips.
//
// Each such declaration gets an older equivalent written just BEFORE it, so newer engines
// still use the original (the later declaration wins) and old ones keep the fallback.
// Two-value inline shorthands depend on writing direction and are left alone.
// Run on the final CSS (vite.config.ts, generateBundle).
import postcss from "postcss";

const DYN_VH = /(\d*\.?\d+)[dsl]vh\b/g;
const SIDES = {
  "padding-inline": ["padding-left", "padding-right"],
  "margin-inline": ["margin-left", "margin-right"],
  "padding-block": ["padding-top", "padding-bottom"],
  "margin-block": ["margin-top", "margin-bottom"],
  "inset-inline": ["left", "right"],
  "inset-block": ["top", "bottom"],
};
// As a browser applies them: the three properties, then `transform`.
const MOVES = ["translate", "rotate", "scale", "transform"];
const SEPARATE = MOVES.slice(0, 3);
const moveVar = (prop) => `--old-webkit-${prop}`;

function before(decl, prop, value) {
  decl.cloneBefore({ prop, value });
}

/** `translate: a b` and the like as the same `transform` function. */
function moveFunction(prop, value) {
  if (value === "none") return " ";
  if (prop === "transform") return value;
  const args = postcss.list.space(value);
  if (prop === "rotate") return `rotate(${value})`;
  return `${prop}${args.length === 3 ? "3d" : ""}(${args.join(",")})`;
}

/** Percentages as numbers: an old `scale()` takes no others. */
const unpercent = (value) => value.replace(/(-?\d*\.?\d+)%/g, (_, n) => String(Number(n) / 100));

function inKeyframes(rule) {
  return rule.parent?.type === "atrule" && /keyframes$/i.test(rule.parent.name);
}

/** The rules for engines without the separate transform properties or `aspect-ratio`, each right
 *  after the rule it stands in for, so the cascade between them stays the same. */
function addSupportsFallbacks(root) {
  const rules = [];
  root.walkRules((rule) => {
    if (!inKeyframes(rule)) rules.push(rule);
  });
  const moved = rules.some((r) => r.nodes.some((n) => n.type === "decl" && SEPARATE.includes(n.prop)));
  for (const rule of rules) {
    const decls = rule.nodes.filter((n) => n.type === "decl");
    // `transform` too once anything moves: a hover's transform would undo a translate-*.
    const moves = moved ? decls.filter((d) => MOVES.includes(d.prop)) : [];
    const ratio = decls.filter((d) => d.prop === "aspect-ratio").pop();
    if (ratio && !/:(before|after)\b/.test(rule.selector)) {
      const body =
        ratio.value === "auto"
          ? "content:none"
          : `content:"";float:left;width:0;flex:none;padding-top:calc(100%/(${ratio.value}))`;
      const sel = rule.selectors.map((s) => `${s}:before`).join(",");
      rule.after(`@supports not (aspect-ratio:1){${sel}{${body}}}`);
    }
    if (moves.length) {
      const body = [
        ...decls.filter((d) => /^--tw-scale-[xyz]$/.test(d.prop) && d.value.includes("%")).map((d) => `${d.prop}:${unpercent(d.value)}`),
        ...moves.map((d) => `${moveVar(d.prop)}:${moveFunction(d.prop, d.prop === "scale" ? unpercent(d.value) : d.value)}${d.important ? "!important" : ""}`),
        `transform:${MOVES.map((p) => `var(${moveVar(p)})`).join(" ")}${moves.some((d) => d.important) ? "!important" : ""}`,
      ].join(";");
      rule.after(`@supports not (translate:0){${rule.selector}{${body}}}`);
    }
  }
  // Custom properties are inherited: without this an element would also move as its parent does.
  if (moved) {
    root.prepend(`@supports not (translate:0){*,:before,:after{${MOVES.map((p) => `${moveVar(p)}: `).join(";")}}}`);
  }
}

/** `supports: false` leaves out the `@supports not` rules: the guest pages, which have a size budget. */
export function addOldWebkitFallbacks(css, { supports = true } = {}) {
  if (!/[dsl]vh\b|(padding|margin|inset)-(inline|block)\s*:|[{;]\s*(inset|translate|rotate|scale|aspect-ratio)\s*:/.test(css)) return css;
  const root = postcss.parse(css);
  if (supports) addSupportsFallbacks(root);
  root.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    if (DYN_VH.test(decl.value)) {
      DYN_VH.lastIndex = 0;
      before(decl, decl.prop, decl.value.replace(DYN_VH, "$1vh"));
    }
    DYN_VH.lastIndex = 0;
    const sides = SIDES[prop];
    if (sides) {
      const parts = postcss.list.space(decl.value);
      if (parts.length === 1) {
        for (const side of sides) before(decl, side, decl.value);
      } else if (parts.length === 2 && prop.endsWith("-block")) {
        before(decl, sides[0], parts[0]);
        before(decl, sides[1], parts[1]);
      }
      return;
    }
    if (prop === "inset") {
      const p = postcss.list.space(decl.value);
      const [t, r = t, b = t, l = r] = p;
      if (p.length >= 1 && p.length <= 4) {
        before(decl, "top", t);
        before(decl, "right", r);
        before(decl, "bottom", b);
        before(decl, "left", l);
      }
    }
  });
  return root.toResult({ map: false }).css;
}
