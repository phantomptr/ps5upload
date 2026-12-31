// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
// @ts-expect-error -- as above.
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SRC: string = readFileSync(new URL("../public/boot-guard.js", import.meta.url), "utf8");

interface Node_ {
  tagName: string;
  id: string;
  children: Node_[];
  text: string;
  parentNode: Node_ | null;
  firstChild: Node_ | null;
  style: Record<string, string>;
  setAttribute(): void;
  appendChild(c: Node_): Node_;
  removeChild(c: Node_): void;
}

function el(tagName: string): Node_ {
  const n: Node_ = {
    tagName,
    id: "",
    children: [],
    text: "",
    parentNode: null,
    firstChild: null,
    style: {},
    setAttribute() {},
    appendChild(c) {
      c.parentNode = n;
      n.children.push(c);
      n.firstChild = n.children[0] ?? null;
      return c;
    },
    removeChild(c) {
      n.children = n.children.filter((x) => x !== c);
      n.firstChild = n.children[0] ?? null;
    },
  };
  return n;
}

function harness(over: Record<string, unknown> = {}) {
  const body = el("BODY");
  const root = el("DIV");
  root.id = "root";
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const timers: Array<() => void> = [];
  const doc = {
    body,
    documentElement: body,
    getElementById: (id: string) => (id === "root" ? root : null),
    createElement: (t: string) => el(t.toUpperCase()),
    createTextNode: (text: string) => Object.assign(el("#text"), { text }),
  };
  const win: Record<string, unknown> = {
    Promise,
    fetch: () => {},
    Map,
    Set,
    navigator: { userAgent: "UA-test" },
    addEventListener: (k: string, f: (e: unknown) => void) => (listeners[k] ||= []).push(f),
    setTimeout: (f: () => void) => timers.push(f),
    ...over,
  };
  win.getComputedStyle = over.getComputedStyle ?? (() => ({ marginTop: "0px" }));
  vm.runInNewContext(SRC, { window: win, document: doc, Object, Array });
  const notice = () => body.children.find((c) => c.id === "ps5u-boot-notice");
  return { root, listeners, timers, notice, mount: () => root.appendChild(el("DIV")) };
}

describe("boot guard (#352)", () => {
  it("is plain ES5: nothing the oldest WebView could fail to parse", () => {
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code).not.toMatch(/=>|`|\bconst\b|\blet\b|\?\.|\?\?|\bclass\b|\basync\b|\bawait\b|\.\.\./);
    expect(() => new vm.Script(SRC)).not.toThrow();
  });

  it("shows nothing when the app starts", () => {
    const h = harness();
    h.mount();
    h.timers[0]();
    expect(h.notice()).toBeUndefined();
  });

  it("shows the notice when nothing rendered by the timeout", () => {
    const h = harness();
    h.timers[0]();
    expect(h.notice()).toBeDefined();
  });

  it("removes the notice if the app does start late", () => {
    const h = harness();
    h.timers[0]();
    h.mount();
    h.timers[1]();
    expect(h.notice()).toBeUndefined();
  });

  it("shows the notice at once on a SyntaxError", () => {
    const h = harness();
    h.listeners.error[0]({ message: "SyntaxError: Unexpected token '?'", target: {} });
    expect(h.notice()).toBeDefined();
  });

  // main.tsx loads the rest with import(): what stops it there is a rejected promise, not an error.
  it("shows the notice at once when a part loaded later cannot run (#1332)", () => {
    const h = harness();
    h.listeners.unhandledrejection[0]({ reason: new SyntaxError("Invalid regular expression: invalid group specifier name") });
    expect(h.notice()).toBeDefined();
  });

  it("ignores another rejected promise, and any once the app runs", () => {
    const h = harness();
    h.listeners.unhandledrejection[0]({ reason: new Error("Network request failed") });
    h.listeners.unhandledrejection[0]({});
    expect(h.notice()).toBeUndefined();
    h.mount();
    h.listeners.unhandledrejection[0]({ reason: new SyntaxError("x") });
    expect(h.notice()).toBeUndefined();
  });

  it("says that the page did not arrive, and loads it again on request, when it comes from a server", () => {
    const words = (n?: Node_): string => (n ? n.text + n.children.map(words).join(" ") : "");
    const gone = { reason: new TypeError("Failed to fetch dynamically imported module: http://nas/assets/app.js") };
    let reloads = 0;
    const at = (protocol: string, hostname: string) => harness({ location: { protocol, hostname, reload: () => reloads++ } });
    const web = at("http:", "192.168.1.20");
    web.listeners.unhandledrejection[0](gone);
    expect(words(web.notice())).toContain("could not be loaded");
    expect(words(web.notice())).not.toContain("too old");
    const button = web.notice()!.children.find((c) => c.tagName === "BUTTON") as unknown as { onclick: () => void };
    button.onclick();
    expect(reloads).toBe(1);
    // The app has its files with it: nothing about a connection there.
    for (const app of [at("tauri:", "localhost"), at("http:", "tauri.localhost")]) {
      app.listeners.unhandledrejection[0](gone);
      expect(app.notice()).toBeUndefined();
      app.timers[0]();
      expect(words(app.notice())).toContain("too old");
    }
  });

  it("shows the notice when a script fails to load", () => {
    const h = harness();
    h.listeners.error[0]({ target: { tagName: "SCRIPT" } });
    expect(h.notice()).toBeDefined();
  });

  it("ignores an unrelated runtime error", () => {
    const h = harness();
    h.listeners.error[0]({ message: "Network request failed", target: {} });
    expect(h.notice()).toBeUndefined();
  });

  it("shows the notice when the app rendered but its stylesheet did not apply", () => {
    const h = harness({ getComputedStyle: () => ({ marginTop: "8px", getPropertyValue: () => "" }) });
    h.mount();
    h.timers[0]();
    h.timers[1]();
    expect(h.notice()).toBeUndefined();
    h.timers[2]();
    expect(h.notice()).toBeDefined();
  });

  // #917: a current phone showed the notice over an app that was drawn as it should be.
  it("does not cover an app whose stylesheet is there, or came late", () => {
    const there = harness({ getComputedStyle: () => ({ marginTop: "8px", getPropertyValue: () => "#fff" }) });
    there.mount();
    there.timers[0]();
    expect(there.timers).toHaveLength(1);
    expect(there.notice()).toBeUndefined();

    let margin = "8px";
    const late = harness({ getComputedStyle: () => ({ marginTop: margin, getPropertyValue: () => "" }) });
    late.mount();
    for (let i = 0; i < 3; i++) late.timers[i]();
    expect(late.notice()).toBeDefined();
    margin = "0px";
    late.timers[3]();
    expect(late.notice()).toBeUndefined();
  });

  it("stays quiet when the stylesheet applied", () => {
    const h = harness({ getComputedStyle: () => ({ marginTop: "0px" }) });
    h.mount();
    h.timers[0]();
    expect(h.notice()).toBeUndefined();
  });

  it("shows the notice at once when a needed feature is missing", () => {
    const h = harness({ fetch: undefined });
    expect(h.notice()).toBeDefined();
  });
});
