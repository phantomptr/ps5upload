import { describe, expect, it } from "vitest";

// @ts-expect-error plain .mjs helper, no type declarations
import { addOldWebkitFallbacks } from "./oldWebkit.mjs";

describe("addOldWebkitFallbacks", () => {
  it("gives dynamic viewport heights a vh fallback first, so Big Sur keeps a fixed app height", () => {
    expect(addOldWebkitFallbacks("html,body,#root{height:100dvh}")).toBe(
      "html,body,#root{height:100vh;height:100dvh}",
    );
    expect(addOldWebkitFallbacks(".m{max-height:calc(100dvh - .5rem)}")).toBe(
      ".m{max-height:calc(100vh - .5rem);max-height:calc(100dvh - .5rem)}",
    );
    expect(addOldWebkitFallbacks(".s{min-height:90svh}")).toBe(".s{min-height:90vh;min-height:90svh}");
  });

  it("writes left/right before a one-value inline padding or margin", () => {
    expect(addOldWebkitFallbacks(".px-4{padding-inline:calc(var(--spacing) * 4)}")).toBe(
      ".px-4{padding-left:calc(var(--spacing) * 4);padding-right:calc(var(--spacing) * 4);padding-inline:calc(var(--spacing) * 4)}",
    );
    expect(addOldWebkitFallbacks(".mx{margin-inline:auto!important}")).toBe(
      ".mx{margin-left:auto!important;margin-right:auto!important;margin-inline:auto!important}",
    );
  });

  it("splits block shorthands and inset, and leaves direction-dependent two-value inline alone", () => {
    expect(addOldWebkitFallbacks(".py{padding-block:1px 2px}")).toBe(
      ".py{padding-top:1px;padding-bottom:2px;padding-block:1px 2px}",
    );
    expect(addOldWebkitFallbacks(".i{inset:0}")).toBe(".i{top:0;right:0;bottom:0;left:0;inset:0}");
    expect(addOldWebkitFallbacks(".x{padding-inline:1px 2px}")).toBe(".x{padding-inline:1px 2px}");
  });

  it("writes the sides before a one-value inset-inline or inset-block", () => {
    expect(addOldWebkitFallbacks(".i{inset-inline:3px}")).toBe(".i{left:3px;right:3px;inset-inline:3px}");
    expect(addOldWebkitFallbacks(".b{inset-block:1px 2px}")).toBe(".b{top:1px;bottom:2px;inset-block:1px 2px}");
  });

  it("moves, turns and scales with transform where the separate properties are unknown", () => {
    const reset =
      "@supports not (translate:0){*,:before,:after{--old-webkit-translate: ;--old-webkit-rotate: ;--old-webkit-scale: ;--old-webkit-transform: }}";
    const all = "transform:var(--old-webkit-translate) var(--old-webkit-rotate) var(--old-webkit-scale) var(--old-webkit-transform)";
    expect(addOldWebkitFallbacks(".t{translate:var(--x) var(--y)}")).toBe(
      `${reset}.t{translate:var(--x) var(--y)}@supports not (translate:0){.t{--old-webkit-translate:translate(var(--x),var(--y));${all}}}`,
    );
    expect(addOldWebkitFallbacks(".r{rotate:90deg}")).toContain(`.r{--old-webkit-rotate:rotate(90deg);${all}}`);
    expect(addOldWebkitFallbacks(".s{--tw-scale-x:calc(95% * -1);scale:var(--tw-scale-x) 50%}")).toContain(
      `.s{--tw-scale-x:calc(0.95 * -1);--old-webkit-scale:scale(var(--tw-scale-x),0.5);${all}}`,
    );
    // A hover's own transform keeps the element where translate put it.
    expect(addOldWebkitFallbacks(".t{translate:0 1px}.h:hover{transform:translateY(-1px)}")).toContain(
      `.h:hover{--old-webkit-transform:translateY(-1px);${all}}`,
    );
    expect(addOldWebkitFallbacks(".h{transform:scale(2)}")).toBe(".h{transform:scale(2)}");
    expect(addOldWebkitFallbacks(".t{translate:0 1px}", { supports: false })).toBe(".t{translate:0 1px}");
    const frames = "@keyframes k{to{rotate:90deg}}";
    expect(addOldWebkitFallbacks(frames)).toBe(frames);
  });

  it("holds a box's shape open where aspect-ratio is unknown", () => {
    expect(addOldWebkitFallbacks(".a,.b{aspect-ratio:3/4}")).toBe(
      '.a,.b{aspect-ratio:3/4}@supports not (aspect-ratio:1){.a:before,.b:before{content:"";float:left;width:0;flex:none;padding-top:calc(100%/(3/4))}}',
    );
    expect(addOldWebkitFallbacks(".a{aspect-ratio:auto}")).toBe(
      ".a{aspect-ratio:auto}@supports not (aspect-ratio:1){.a:before{content:none}}",
    );
  });

  it("leaves other CSS untouched", () => {
    const css = ".a{color:red}.b{inset-inline-start:0}";
    expect(addOldWebkitFallbacks(css)).toBe(css);
  });
});
