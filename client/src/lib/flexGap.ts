// Spacing for `gap` in flex layouts on an engine without it (WebKit before 14.1: iOS 14.0 to 14.4,
// macOS 11 as shipped). There `gap` works in grids only, so icons touched their labels and buttons
// touched each other all over the app. CSS cannot ask for it (`@supports (gap: 1px)` is true because
// of grids), and cannot space an icon from the bare text after it. So, only where a measurement says
// it is missing (hasFlexGap, main.tsx), the gap each container asks for is put on its items as
// margins, before the page is painted.

type Side = "marginTop" | "marginBottom" | "marginLeft" | "marginRight";
export type Margins = Partial<Record<Side, number>>;
export interface GapLayout {
  display: string;
  direction: string;
  wrap: string;
  rtl: boolean;
  rowGap: number;
  columnGap: number;
}

const OPPOSITE: Record<Side, Side> = {
  marginTop: "marginBottom",
  marginBottom: "marginTop",
  marginLeft: "marginRight",
  marginRight: "marginLeft",
};

/** The margins that stand in for a container's gap. `items` are what it lays out, in order: an
 *  element, or null for bare text (which takes no margin: the element beside it gets it). A side
 *  that is `auto` stays so where the other item can take the gap. */
export function gapMargins<T>(
  l: GapLayout,
  container: T,
  items: (T | null)[],
  auto: (item: T, side: Side) => boolean = () => false,
): [T, Margins][] {
  if (!/flex$/.test(l.display)) return [];
  const out: [T, Margins][] = [];
  const column = l.direction.startsWith("column");
  const main = column ? l.rowGap : l.columnGap;
  const reversed = l.direction.endsWith("-reverse") !== (!column && l.rtl);
  const before: Side = column ? (reversed ? "marginBottom" : "marginTop") : reversed ? "marginRight" : "marginLeft";
  const wraps = !column && l.wrap !== "nowrap";
  if (main > 0) {
    for (let i = 1; i < items.length; i++) {
      const ends: [T | null, Side][] = [
        [items[i], before],
        [items[i - 1], OPPOSITE[before]],
      ];
      // Lines that wrap: the space goes after an item, so a new line starts at the edge.
      if (wraps) ends.reverse();
      const can = ends.filter((e): e is [T, Side] => e[0] !== null);
      const to = can.find(([item, side]) => !auto(item, side)) ?? can[0];
      if (to) out.push([to[0], { [to[1]]: main }]);
    }
  }
  if (wraps && l.rowGap > 0 && items.length > 1) {
    // Half above and half below each item, taken back from the container: one line stays as it was.
    const half = l.rowGap / 2;
    for (const item of items) if (item !== null) out.push([item, { marginTop: half, marginBottom: half }]);
    out.push([container, { marginTop: -half, marginBottom: -half }]);
  }
  return out;
}

const SIDES: Side[] = ["marginTop", "marginBottom", "marginLeft", "marginRight"];
const px = (v: string) => Number.parseFloat(v) || 0;
const isAuto = (v: string) => v === "auto";

/** What the stylesheets say about a page: who asks for a gap, and whose margin is `auto`. */
interface Rules {
  gap: string;
  auto: Map<string, string[]>;
}

function readRules(root: Document | ShadowRoot): Rules {
  const gap = new Set(['[style*="gap"]']);
  const auto = new Map<string, string[]>();
  const walk = (rules: CSSRuleList) => {
    for (const r of Array.from(rules)) {
      const { style, selectorText } = r as CSSStyleRule;
      if (style && selectorText) {
        // By name: a longhand set with var() has no value of its own to read here.
        for (const name of Array.from(style)) {
          if (name === "row-gap" || name === "column-gap") gap.add(selectorText);
          else if (name.startsWith("margin") && isAuto(style.getPropertyValue(name)))
            auto.set(name, [...(auto.get(name) ?? []), selectorText]);
        }
      }
      const inner = (r as CSSMediaRule).cssRules;
      if (inner) walk(inner);
    }
  };
  for (const sheet of [...Array.from(root.styleSheets), ...(root.adoptedStyleSheets ?? [])]) {
    try {
      walk(sheet.cssRules);
    } catch {
      // Another origin's stylesheet cannot be read.
    }
  }
  return { gap: [...gap].join(","), auto };
}

/** The parts of a style attribute that change what is laid out, and how. */
const layoutOf = (style: string | null) => (style?.match(/(display|gap|flex-(direction|wrap|flow)):[^;]*/g) ?? []).join();

/** Keeps the margins up to date as the page (or a shadow root, which a page's own call does not
 *  enter) changes. Returns a function that stops it. */
export function installFlexGap(root: HTMLElement | ShadowRoot = document.documentElement): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView ?? window;
  const scope = root.nodeType === 11 ? (root as ShadowRoot) : doc;
  let rules = readRules(scope);
  const hasGap = (el: Element) => el.matches(rules.gap);
  /** What each container put on which element. */
  const given = new Map<Element, [HTMLElement, Margins][]>();
  /** Everything put on an element, by container (its parent's gap and its own wrapped lines). */
  const onItem = new WeakMap<HTMLElement, Map<Element, Margins>>();
  /** Boxless parents (`display: contents`): their children are the items of what is around them. */
  const boxless = new WeakSet<Element>();

  /** The sides written here, with the element's own inline margin from before. */
  const written = new WeakMap<HTMLElement, Map<Side, string>>();

  /** An `auto` margin, by the element's own style or a rule's: computed styles tell its size only. */
  const auto = (el: HTMLElement, side: Side, rtl: boolean) => {
    if (isAuto(written.get(el)?.get(side) ?? el.style[side])) return true;
    const name = side.slice(6).toLowerCase();
    const logical =
      name === "top" ? "block-start" : name === "bottom" ? "block-end" : (name === "left") !== rtl ? "inline-start" : "inline-end";
    return [`margin-${name}`, `margin-${logical}`].some((n) => rules.auto.get(n)?.some((sel) => el.matches(sel)));
  };
  /** Nothing moves over time while it is measured and written: a transition on everything (a button's
   *  own, or the 0.01 ms of reduced motion) would still give the margin from before, and the gap
   *  would be added to that, again and again. */
  const still = new Map<HTMLElement, [string, string]>();
  const hold = (el: HTMLElement) => {
    if (still.has(el)) return;
    still.set(el, [el.style.getPropertyValue("transition-property"), el.style.getPropertyPriority("transition-property")]);
    el.style.setProperty("transition-property", "none", "important");
  };
  const release = () => {
    // The new margins are taken in first, so they don't start one either.
    for (const el of still.keys()) {
      void win.getComputedStyle(el).marginLeft;
      break;
    }
    for (const [el, [value, priority]] of still) {
      if (value) el.style.setProperty("transition-property", value, priority);
      else el.style.removeProperty("transition-property");
    }
    still.clear();
  };
  const clear = (el: HTMLElement) => {
    for (const [s, before] of written.get(el) ?? []) el.style[s] = before;
    written.delete(el);
  };
  const itemsOf = (c: Element, into: (HTMLElement | null)[] = []) => {
    for (const n of Array.from(c.childNodes)) {
      if (n.nodeType === 3) {
        if (n.nodeValue?.trim()) into.push(null);
      } else if (n.nodeType === 1) {
        const s = win.getComputedStyle(n as Element);
        boxless.delete(n as Element);
        if (s.display === "contents") {
          boxless.add(n as Element);
          itemsOf(n as Element, into);
        } else if (s.display !== "none" && s.position !== "absolute" && s.position !== "fixed") into.push(n as HTMLElement);
      }
    }
    return into;
  };
  const update = (containers: Set<Element>) => {
    const touched = new Set<HTMLElement>();
    for (const c of containers) {
      for (const [el] of given.get(c) ?? []) {
        onItem.get(el)?.delete(c);
        touched.add(el);
      }
      given.delete(c);
    }
    for (const c of containers) hold(c as HTMLElement);
    // All reads, then all writes: one style pass for the whole batch.
    for (const c of containers) {
      if (!c.isConnected || !hasGap(c)) continue;
      const cs = win.getComputedStyle(c);
      if (!/flex$/.test(cs.display)) continue;
      const rtl = cs.direction === "rtl";
      const put = gapMargins<HTMLElement>(
        {
          display: cs.display,
          direction: cs.flexDirection,
          wrap: cs.flexWrap,
          rtl,
          rowGap: px(cs.rowGap),
          columnGap: px(cs.columnGap),
        },
        c as HTMLElement,
        itemsOf(c),
        (el, side) => auto(el, side, rtl),
      );
      if (!put.length) continue;
      given.set(c, put);
      for (const [el, m] of put) {
        let by = onItem.get(el);
        if (!by) onItem.set(el, (by = new Map()));
        const sum: Margins = { ...by.get(c) };
        for (const s of SIDES) if (m[s]) sum[s] = (sum[s] ?? 0) + m[s];
        by.set(c, sum);
        touched.add(el);
      }
    }
    for (const el of touched) {
      hold(el);
      clear(el);
    }
    const writes: [HTMLElement, Side, string][] = [];
    for (const el of touched) {
      const total: Margins = {};
      for (const m of onItem.get(el)?.values() ?? []) for (const s of SIDES) if (m[s]) total[s] = (total[s] ?? 0) + m[s];
      const own = win.getComputedStyle(el);
      // Its margins follow the direction of the box around it.
      const rtl = !!el.parentElement && win.getComputedStyle(el.parentElement).direction === "rtl";
      for (const s of SIDES) {
        const gap = total[s];
        const mine = own[s];
        // Not laid out (in something hidden): what `auto` comes to is not known before it shows.
        if (!gap || isAuto(mine)) continue;
        // The gap comes on top of the item's own margin; an auto one only has to be as wide.
        if (!auto(el, s, rtl)) writes.push([el, s, mine.endsWith("px") ? `${px(mine) + gap}px` : `calc(${mine} + ${gap}px)`]);
        else if (px(mine) < gap) writes.push([el, s, `${gap}px`]);
      }
    }
    for (const [el, s, v] of writes) {
      let sides = written.get(el);
      if (!sides) written.set(el, (sides = new Map()));
      sides.set(s, el.style[s]);
      el.style[s] = v;
    }
    release();
  };

  const collect = (el: Element | ShadowRoot, into: Set<Element>) => {
    if (el.nodeType === 1 && hasGap(el as Element)) into.add(el as Element);
    for (const c of Array.from(el.querySelectorAll(rules.gap))) into.add(c);
  };
  const all = () => {
    const s = new Set<Element>(given.keys());
    collect(root, s);
    update(s);
    // Nothing is left to hear about: the changes up to here are in, and the rest are the margins.
    seen.takeRecords();
  };
  /** What lays this element's children out: itself, or the box around it when it has none. */
  const around = (el: Element | null, into: Set<Element>) => {
    let c = el;
    while (c && boxless.has(c)) c = c.parentElement;
    if (c && (hasGap(c) || given.has(c))) into.add(c);
  };
  const seen = new win.MutationObserver((records) => {
    const s = new Set<Element>();
    for (const r of records) {
      const el = r.target as Element;
      if (r.type === "attributes") {
        const style = r.attributeName === "style";
        if (el === doc.documentElement) {
          // The text size, the direction, the theme: every gap may be another.
          if (r.oldValue === el.getAttribute(r.attributeName ?? "")) continue;
          all();
          return;
        }
        if (style && layoutOf(r.oldValue) === layoutOf(el.getAttribute("style"))) continue;
        // Shown, hidden or moved: what it is in lays out again, and for more than a class what is in it.
        around(el.parentElement, s);
        if (r.attributeName !== "class") collect(el, s);
      }
      around(el, s);
      for (const n of Array.from(r.addedNodes)) if (n.nodeType === 1) collect(n as Element, s);
      for (const n of Array.from(r.removedNodes)) {
        if (n.nodeType !== 1 || n.isConnected) continue;
        const gone = new Set<Element>();
        collect(n as Element, gone);
        for (const c of gone) given.delete(c);
      }
    }
    if (!s.size) return;
    update(s);
    seen.takeRecords();
  });
  // Reduced motion puts a transition on the page's own text size too, which the gaps follow.
  if (scope === doc) doc.documentElement.style.setProperty("transition-property", "none", "important");
  seen.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ["class", "hidden", "dir", "style"],
  });
  // Breakpoints change gaps and directions; a stylesheet may come after its page.
  win.addEventListener("resize", all);
  const loaded = (e: Event) => {
    // Scripts are preloaded with links too.
    if ((e.target as HTMLLinkElement | null)?.rel !== "stylesheet") return;
    rules = readRules(scope);
    all();
  };
  win.addEventListener("load", loaded, true);
  all();
  return () => {
    seen.disconnect();
    win.removeEventListener("resize", all);
    win.removeEventListener("load", loaded, true);
  };
}
