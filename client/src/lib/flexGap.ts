// Spacing for `gap` in flex layouts on an engine without it (WebKit before 14.1: iOS 14.0 to 14.4,
// macOS 11 as shipped). There `gap` works in grids only, so icons touched their labels and buttons
// touched each other all over the app. CSS cannot ask for it (`@supports (gap: 1px)` is true because
// of grids), and cannot space an icon from the bare text after it. So, only where a measurement says
// it is missing (hasFlexGap, main.tsx), the gap each container asks for is put on its items as margins, before
// the page is painted.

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
 *  element, or null for bare text (which takes no margin: the element beside it gets it). */
export function gapMargins<T>(l: GapLayout, container: T, items: (T | null)[]): [T, Margins][] {
  if (!/flex$/.test(l.display)) return [];
  const out: [T, Margins][] = [];
  const column = l.direction.startsWith("column");
  const main = column ? l.rowGap : l.columnGap;
  const reversed = l.direction.endsWith("-reverse") !== (!column && l.rtl);
  const before: Side = column ? (reversed ? "marginBottom" : "marginTop") : reversed ? "marginRight" : "marginLeft";
  const wraps = !column && l.wrap !== "nowrap";
  if (main > 0) {
    for (let i = 1; i < items.length; i++) {
      const prev = items[i - 1];
      const item = items[i];
      // Lines that wrap: the space goes after an item, so a new line starts at the edge.
      if (wraps && prev !== null) out.push([prev, { [OPPOSITE[before]]: main }]);
      else if (item !== null) out.push([item, { [before]: main }]);
      else if (prev !== null) out.push([prev, { [OPPOSITE[before]]: main }]);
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
/** Classes of index.css that set a gap of their own. */
const OWN_GAP = ["badge", "console-row", "action-tile-inner", "metric-row"];
const CONTAINERS = ['[class*="gap-"]', ...OWN_GAP.map((c) => `.${c}`)].join(",");
const GAP_CLASS = new RegExp(`(^|[\\s:])(!?gap-|(${OWN_GAP.join("|")})(\\s|$))`);
const hasGap = (el: Element) => GAP_CLASS.test(el.getAttribute("class") ?? "");
/** `ms-auto` and the like push an item away by themselves. */
const pushes = (el: Element) => /(^|[\s:])!?m[xytblres]?-auto(\s|$)/.test(el.getAttribute("class") ?? "");

/** Keeps the margins up to date as the page changes. Returns a function that stops it. */
export function installFlexGap(root: HTMLElement = document.documentElement): () => void {
  const win = root.ownerDocument.defaultView ?? window;
  /** What each container put on which element. */
  const given = new Map<Element, [HTMLElement, Margins][]>();
  /** Everything put on an element, by container (its parent's gap and its own wrapped lines). */
  const onItem = new WeakMap<HTMLElement, Map<Element, Margins>>();

  /** The sides written here, with the element's own inline margin from before. */
  const written = new WeakMap<HTMLElement, Map<Side, string>>();

  const clear = (el: HTMLElement) => {
    for (const [s, before] of written.get(el) ?? []) el.style[s] = before;
    written.delete(el);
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
    // All reads, then all writes: one style pass for the whole batch.
    for (const c of containers) {
      if (!c.isConnected || !hasGap(c)) continue;
      const cs = win.getComputedStyle(c);
      if (!/flex$/.test(cs.display)) continue;
      const items: (HTMLElement | null)[] = [];
      for (const n of Array.from(c.childNodes)) {
        if (n.nodeType === 3) {
          if (n.nodeValue?.trim()) items.push(null);
        } else if (n.nodeType === 1) {
          const s = win.getComputedStyle(n as Element);
          if (s.display !== "none" && s.position !== "absolute" && s.position !== "fixed") items.push(n as HTMLElement);
        }
      }
      const put = gapMargins<HTMLElement>(
        {
          display: cs.display,
          direction: cs.flexDirection,
          wrap: cs.flexWrap,
          rtl: cs.direction === "rtl",
          rowGap: px(cs.rowGap),
          columnGap: px(cs.columnGap),
        },
        c as HTMLElement,
        items,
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
    const writes: [HTMLElement, Side, number][] = [];
    for (const el of touched) {
      const total: Margins = {};
      for (const m of onItem.get(el)?.values() ?? []) for (const s of SIDES) if (m[s]) total[s] = (total[s] ?? 0) + m[s];
      const own = win.getComputedStyle(el);
      const auto = pushes(el);
      for (const s of SIDES) {
        const mine = px(own[s]);
        // The gap comes on top of the item's own margin; an auto one already makes the room.
        const gap = total[s];
        if (gap && !(auto && mine !== 0)) writes.push([el, s, mine + gap]);
      }
    }
    for (const [el, s, v] of writes) {
      let sides = written.get(el);
      if (!sides) written.set(el, (sides = new Map()));
      sides.set(s, el.style[s]);
      el.style[s] = `${v}px`;
    }
  };

  const collect = (el: Element, into: Set<Element>) => {
    if (hasGap(el)) into.add(el);
    for (const c of Array.from(el.querySelectorAll(CONTAINERS))) if (hasGap(c)) into.add(c);
  };
  const all = () => {
    const s = new Set<Element>(given.keys());
    collect(root, s);
    update(s);
  };
  const seen = new win.MutationObserver((records) => {
    const s = new Set<Element>();
    for (const r of records) {
      const el = r.target as Element;
      if (hasGap(el) || given.has(el)) s.add(el);
      if (r.type === "attributes") {
        // Shown, hidden or moved: what it is in lays out again.
        const p = el.parentElement;
        if (p && hasGap(p)) s.add(p);
      }
      for (const n of Array.from(r.addedNodes)) if (n.nodeType === 1) collect(n as Element, s);
      for (const n of Array.from(r.removedNodes)) {
        if (n.nodeType !== 1 || n.isConnected) continue;
        const gone = new Set<Element>();
        collect(n as Element, gone);
        for (const c of gone) given.delete(c);
      }
    }
    if (s.size) update(s);
  });
  seen.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden", "dir"] });
  // Breakpoints change gaps and directions; a stylesheet may come after its page.
  win.addEventListener("resize", all);
  const loaded = (e: Event) => {
    if ((e.target as Element | null)?.nodeName === "LINK") all();
  };
  win.addEventListener("load", loaded, true);
  all();
  return () => {
    seen.disconnect();
    win.removeEventListener("resize", all);
    win.removeEventListener("load", loaded, true);
  };
}
