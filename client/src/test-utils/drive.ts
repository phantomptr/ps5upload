// Runs one component without a DOM: its hooks work (state, refs, effects with their clean-ups), and
// what it renders can be searched for the props of any element, to press its buttons. Only the
// component itself runs; the ones it renders stay elements. `hide` and `show` do what a hidden
// <Activity> does to its effects.
import * as React from "react";
import type { ComponentType, ReactElement } from "react";

type AnyProps = Record<string, unknown>;
interface Effect {
  run: () => void | (() => void);
  deps?: readonly unknown[];
  due: boolean;
  undo?: void | (() => void);
}

const internals = (React as unknown as Record<string, { H: unknown }>)
  .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
  !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

export interface Driven<P> {
  /** Renders again, with other props when given, until nothing changes. */
  render: (props?: P) => void;
  /** Lets what is under way settle, then renders again. */
  settle: () => Promise<void>;
  /** The props of the first element that `match` accepts. */
  find: (match: (props: AnyProps, type: unknown) => boolean) => AnyProps;
  has: (match: (props: AnyProps, type: unknown) => boolean) => boolean;
  /** All text in what it renders. */
  text: () => string;
  hide: () => void;
  show: () => void;
}

export function drive<P extends object>(Component: ComponentType<P>, initial: P): Driven<P> {
  const slots: unknown[] = [];
  const effects: Effect[] = [];
  let props = initial;
  let tree: unknown = null;
  let at = 0;
  let dirty = false;
  let hidden = false;

  const slot = <T>(make: () => T): { v: T } => (slots[at++] ??= { v: make() }) as { v: T };
  const useReducer = (reduce: (s: unknown, a: unknown) => unknown, arg: unknown, init?: (a: unknown) => unknown) => {
    const cell = slot(() => (init ? init(arg) : arg));
    const send = slot(() => (action: unknown) => {
      const next = reduce(cell.v, action);
      if (Object.is(next, cell.v)) return;
      cell.v = next;
      dirty = true;
    });
    return [cell.v, send.v];
  };
  const useEffect = (run: Effect["run"], deps?: readonly unknown[]) => {
    const e = slot<Effect>(() => {
      const made: Effect = { run, due: true };
      effects.push(made);
      return made;
    }).v;
    if (!same(e.deps, deps)) e.due = true;
    e.run = run;
    e.deps = deps;
  };
  const remember = (make: () => unknown, deps?: readonly unknown[]) => {
    const cell = slot<{ value: unknown; deps?: readonly unknown[] } | null>(() => null);
    if (!cell.v || !same(cell.v.deps, deps)) cell.v = { value: make(), deps };
    return cell.v.value;
  };
  let ids = 0;
  const hooks = {
    useReducer,
    useState: (init: unknown) =>
      useReducer(
        (s, a) => (typeof a === "function" ? (a as (s: unknown) => unknown)(s) : a),
        init,
        (i) => (typeof i === "function" ? (i as () => unknown)() : i),
      ),
    useEffect,
    useLayoutEffect: useEffect,
    useInsertionEffect: useEffect,
    useImperativeHandle: () => {},
    useRef: (init: unknown) => slot(() => ({ current: init })).v,
    useMemo: remember,
    useCallback: (fn: unknown, deps?: readonly unknown[]) => remember(() => fn, deps),
    useContext: (c: { _currentValue: unknown }) => c._currentValue,
    // Read straight: a store that changes shows at the next render.
    useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
    useId: () => slot(() => `id${ids++}`).v,
    useTransition: () => [false, (fn: () => void) => fn()],
    useDeferredValue: (v: unknown) => v,
    useDebugValue: () => {},
  };

  const render = (next?: P) => {
    if (next) props = next;
    for (let i = 0; i < 50; i++) {
      dirty = false;
      at = 0;
      const outer = internals.H;
      internals.H = hooks;
      try {
        tree = (Component as (p: P) => unknown)(props);
      } finally {
        internals.H = outer;
      }
      if (!hidden) {
        const due = effects.filter((e) => e.due);
        for (const e of due) e.undo?.();
        for (const e of due) {
          e.due = false;
          e.undo = e.run();
        }
      }
      if (!dirty) return;
    }
    throw new Error("drive: the component never stops rendering");
  };

  function* elements(node: unknown, seen = new Set<unknown>()): Generator<ReactElement<AnyProps>> {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const n of node) yield* elements(n, seen);
    } else if (React.isValidElement(node)) {
      yield node as ReactElement<AnyProps>;
      for (const v of Object.values((node as ReactElement<AnyProps>).props)) yield* elements(v, seen);
    }
  }
  const seek = (match: (p: AnyProps, type: unknown) => boolean) => {
    for (const el of elements(tree)) if (match(el.props, el.type)) return el.props;
    return null;
  };
  const words = (node: unknown): string => {
    if (typeof node === "string" || typeof node === "number") return `${node} `;
    if (Array.isArray(node)) return node.map(words).join("");
    return React.isValidElement(node) ? words((node.props as AnyProps).children) : "";
  };

  render();
  return {
    render,
    settle: async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      render();
    },
    find: (match) => {
      const got = seek(match);
      if (!got) throw new Error("drive: no such element");
      return got;
    },
    has: (match) => seek(match) !== null,
    text: () => words(tree),
    hide: () => {
      hidden = true;
      for (const e of effects) {
        e.undo?.();
        e.undo = undefined;
      }
    },
    show: () => {
      hidden = false;
      for (const e of effects) e.due = true;
      render();
    },
  };
}
