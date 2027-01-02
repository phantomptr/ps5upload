// Spacing for `gap` in flex layouts on an engine without it (WebKit before 14.1: iOS 14.0 to 14.4,
// macOS 11 as shipped). There `gap` works in grids only, so icons touched their labels and buttons
// touched each other all over the app. CSS cannot ask for it (`@supports (gap: 1px)` is true because
// of grids), and cannot space an icon from the bare text after it. So, only where a measurement says
// it is missing (hasFlexGap, main.tsx), the gap each container asks for is put on its items as
// margins, before the page is painted.

type Side = "marginTop" | "marginBottom" | "marginLeft" | "marginRight";
type Padding = "paddingTop" | "paddingBottom" | "paddingLeft" | "paddingRight";
/** What is added to an element's own margins and, for a container, taken off its padding. */
export type Margins = Partial<Record<Side | Padding, number>>;
export interface GapLayout {
  display: string;
  direction: string;
  wrap: string;
  rtl: boolean;
  rowGap: number;
  columnGap: number;
  /** What a container has to give, from nothing. */
  padding?: Partial<Record<Padding, number>>;
  /** The container may reach past its end by a gap, with a negative margin (see `mayReach`). */
  stretches?: boolean;
}

const OPPOSITE: Record<Side, Side> = {
  marginTop: "marginBottom",
  marginBottom: "marginTop",
  marginLeft: "marginRight",
  marginRight: "marginLeft",
};

/** The margins that stand in for a container's gap. `items` are what it lays out, in order: an
 *  element, or null for bare text (which takes no margin: the element beside it gets it; in a row
 *  that wraps, put text in an element, or a line of it sits half a gap off). A side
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
  const end = OPPOSITE[before];
  const pad = (side: Side) => l.padding?.[side.replace("margin", "padding") as Padding] ?? 0;
  /** Take space back from the container: from its padding first, so that a border or background
   *  keeps its size. */
  const back: Margins = {};
  const takeBack = (side: Side, space: number) => {
    const inside = Math.min(space, pad(side));
    if (inside) back[side.replace("margin", "padding") as Padding] = -inside;
    if (space > inside) back[side] = inside - space;
  };
  if (wraps && main > 0 && items.length > 1 && !items.includes(null) && (l.stretches || pad(end) >= main)) {
    // Lines that wrap: after every item, so each line starts and ends at the edge.
    for (const item of items) if (item !== null) out.push([item, { [end]: main }]);
    takeBack(end, main);
  } else if (main > 0) {
    for (let i = 1; i < items.length; i++) {
      const ends: [T | null, Side][] = [
        [items[i], before],
        [items[i - 1], end],
      ];
      // Lines that wrap where the container has nothing to give back: every line still starts at the
      // edge, but may end a gap before it.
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
    takeBack("marginTop", half);
    takeBack("marginBottom", half);
  }
  if (Object.keys(back).length) out.push([container, back]);
  return out;
}

const SIDES: (Side | Padding)[] = ["marginTop", "marginBottom", "marginLeft", "marginRight", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight"];
const px = (v: string) => Number.parseFloat(v) || 0;
const isAuto = (v: string) => v === "auto";

const isPadding = (s: Side | Padding): s is Padding => s.startsWith("padding");
/** Classes that hold an element to a width, which a negative margin cannot widen. */
const SIZED = /(^|[\s:])!?(w-(full|screen|\[|\d)|size-|basis-|max-w-)/;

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

/** What `transition: all` is made to mean on the elements measured here: what is seen to move, but no
 *  margin, padding or gap. Those would still read as before the change, and the gap would be added to that
 *  again and again (reduced motion puts 0.01 ms on everything; some buttons have more). */
const ANIMATED =
  "color, background-color, border-color, box-shadow, opacity, transform, filter, width, height, max-width, max-height, top, right, bottom, left, fill, stroke";
const animatesAll = (cs: CSSStyleDeclaration) => /\b(all|margin|padding|gap)\b/.test(cs.transitionProperty);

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
  const written = new WeakMap<HTMLElement, Map<Side | Padding, string>>();

  /** An `auto` margin, by the element's own style or a rule's: computed styles tell its size only. */
  const auto = (el: HTMLElement, side: Side, rtl: boolean) => {
    if (isAuto(written.get(el)?.get(side) ?? el.style[side])) return true;
    const name = side.slice(6).toLowerCase();
    const logical =
      name === "top" ? "block-start" : name === "bottom" ? "block-end" : (name === "left") !== rtl ? "inline-start" : "inline-end";
    return [`margin-${name}`, `margin-${logical}`].some((n) => rules.auto.get(n)?.some((sel) => el.matches(sel)));
  };
  const clear = (el: HTMLElement) => {
    for (const [s, before] of written.get(el) ?? []) el.style[s] = before;
    written.delete(el);
  };
  const itemsOf = (c: Element, into: (HTMLElement | null)[] = []) => {
    for (const n of Array.from(c.childNodes)) {
      if (n.nodeType === 3) {
        // Pieces of text next to each other are one item.
        if (n.nodeValue?.trim() && (!into.length || into[into.length - 1] !== null)) into.push(null);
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
  /** Whether a row may reach a gap past its end, so that its lines end at the edge. Only where that
   *  is seen (lines not put at the start), and where nothing else would be: no width of its own, no
   *  border or background that grows along, no scrolling area it would stick out of. */
  const mayReach = (c: HTMLElement, cs: CSSStyleDeclaration, rtl: boolean) => {
    if (/^(normal|flex-start|start|left)$/.test(cs.justifyContent)) return false;
    if (SIZED.test(c.getAttribute("class") ?? "") || c.style.width) return false;
    const right = rtl === cs.flexDirection.endsWith("-reverse");
    if (auto(c, right ? "marginRight" : "marginLeft", rtl)) return false;
    const painted = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].some((w) => px(w) > 0);
    if (painted || cs.boxShadow !== "none" || cs.backgroundImage !== "none" || !/^(transparent|rgba\(.*, 0\))$/.test(cs.backgroundColor)) return false;
    for (let p = c.parentElement; p; p = p.parentElement) {
      const ps = win.getComputedStyle(p);
      if (px(right ? ps.paddingRight : ps.paddingLeft) >= px(cs.columnGap)) return true;
      if (ps.overflowX !== "visible") return false;
    }
    return false;
  };
  const update = (containers: Set<Element>) => {
    const touched = new Set<HTMLElement>();
    const animated = new Set<HTMLElement>();
    for (const c of containers) {
      for (const [el] of given.get(c) ?? []) {
        onItem.get(el)?.delete(c);
        touched.add(el);
      }
      given.delete(c);
      touched.add(c as HTMLElement);
    }
    for (const el of touched) clear(el);
    // All reads, then all writes: one style pass for the whole batch.
    for (const c of containers) {
      if (!c.isConnected || !hasGap(c)) continue;
      const cs = win.getComputedStyle(c);
      if (!/flex$/.test(cs.display)) continue;
      if (animatesAll(cs)) animated.add(c as HTMLElement);
      const rtl = cs.direction === "rtl";
      const put = gapMargins<HTMLElement>(
        {
          display: cs.display,
          direction: cs.flexDirection,
          wrap: cs.flexWrap,
          rtl,
          rowGap: px(cs.rowGap),
          columnGap: px(cs.columnGap),
          // A percentage shows only in something hidden, which is done again when it shows.
          padding: Object.fromEntries(SIDES.filter(isPadding).map((p) => [p, cs[p].endsWith("px") ? px(cs[p]) : 0])),
          stretches: cs.flexWrap !== "nowrap" && mayReach(c as HTMLElement, cs, rtl),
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
    for (const el of touched) clear(el);
    const writes: [HTMLElement, Side | Padding, string][] = [];
    for (const el of touched) {
      const total: Margins = {};
      for (const m of onItem.get(el)?.values() ?? []) for (const s of SIDES) if (m[s]) total[s] = (total[s] ?? 0) + m[s];
      const own = win.getComputedStyle(el);
      if (animatesAll(own)) animated.add(el);
      // Its margins follow the direction of the box around it.
      const rtl = !!el.parentElement && win.getComputedStyle(el.parentElement).direction === "rtl";
      for (const s of SIDES) {
        const gap = total[s];
        const mine = own[s];
        // Not laid out (in something hidden): what `auto` comes to is not known before it shows.
        if (!gap || isAuto(mine)) continue;
        // The gap comes on top of the item's own margin; an auto one only has to be as wide.
        if (isPadding(s) || !auto(el, s, rtl)) writes.push([el, s, mine.endsWith("px") ? `${px(mine) + gap}px` : `calc(${mine} + ${gap}px)`]);
        else if (px(mine) < gap) writes.push([el, s, `${gap}px`]);
      }
    }
    for (const [el, s, v] of writes) {
      let sides = written.get(el);
      if (!sides) written.set(el, (sides = new Map<Side | Padding, string>()));
      sides.set(s, el.style[s]);
      el.style[s] = v;
    }
    for (const el of animated) el.style.transitionProperty = ANIMATED;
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
    // (A shadow root changes too, and is no element.)
    if (c?.nodeType === 1 && (hasGap(c) || given.has(c))) into.add(c);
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
  // The page's own text size too, which the gaps follow.
  if (scope === doc) doc.documentElement.style.transitionProperty = ANIMATED;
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
  // (On the document: what a page loads is never announced to its window.)
  doc.addEventListener("load", loaded, true);
  all();
  return () => {
    seen.disconnect();
    win.removeEventListener("resize", all);
    doc.removeEventListener("load", loaded, true);
  };
}
