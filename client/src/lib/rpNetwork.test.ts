import { describe, expect, it } from "vitest";
import { fromLayers, fromPassText, smartNetworks, type Network } from "./rpNetwork";

/** Every pass reads only what was written before it, and the last one doubles the picture. */
function whole(n: Network) {
  const known = new Set(["MAIN"]);
  for (const p of n.passes) {
    for (const r of p.reads) expect(known.has(r), `${r} in ${p.writes}`).toBe(true);
    for (const w of p.writes) known.add(w);
    expect(p.fs.startsWith("#version 300 es")).toBe(true);
  }
  expect(n.passes.map((p) => p.by)).toEqual([...n.passes.slice(1).map(() => 1), 2]);
  expect(n.passes[n.passes.length - 1].writes).toEqual(["MAIN"]);
}

describe("upscaling networks", () => {
  it("reads the two Smart uses, the one with more work first", async () => {
    const [large, small] = await smartNetworks();
    // Every device with WebGL 2 takes four textures at once.
    for (const n of [large, small]) {
      whole(n);
      for (const p of n.passes) expect(p.writes.length).toBeLessThanOrEqual(4);
    }
  });

  it("reads the pass text form", () => {
    const n = fromPassText(
      "t",
      `// licence\n//!DESC one\n//!HOOK MAIN\n//!BIND MAIN\n//!SAVE a\n//!WIDTH MAIN.w\nvec4 hook() { return MAIN_texOff(vec2(1.0, 0.0)); }\n//!DESC two\n//!BIND MAIN\n//!BIND a\n//!SAVE MAIN\n//!WIDTH a.w 2 *\nvec4 hook() { return a_tex(a_pos); }`,
    );
    expect(n.passes.map((p) => p.reads)).toEqual([["MAIN"], ["MAIN", "a"]]);
    expect(n.passes[0].fs).not.toContain("//!");
    whole(n);
  });

  it("makes passes of plain layers, several textures at once and a second set added", () => {
    const w = (n: number) => Array.from({ length: 9 }, () => Array.from({ length: n }, () => 0.5));
    const n = fromLayers("t", {
      add: true,
      layers: [
        { size: 3, reads: "luma", groups: 1, writes: "a", out: 2, relu: true, bias: [[0, 0, 0, 1], [0, 0, 0, 0]], weights: [[w(4)], [w(4)]] },
        { size: 3, reads: "a", groups: 2, writes: "b", out: 2, relu: false, bias: [[0, 0, 0, 0], [0, 0, 0, 0]], weights: [[w(16), w(16)], [w(16), w(16)]] },
        { size: 3, reads: "b", plus: "a", groups: 2, writes: "c", out: 1, relu: false, bias: [[0, 0, 0, 0]], weights: [[w(16), w(16)]] },
      ],
    });
    expect(n.passes.map((p) => p.writes)).toEqual([["a_0", "a_1"], ["b_0", "b_1"], ["c_0"], ["MAIN"]]);
    expect(n.passes[2].reads).toEqual(["b_0", "b_1", "a_0", "a_1"]);
    // Whole numbers are written as decimals: GLSL ES has no int to float by itself.
    expect(n.passes[0].fs).toContain("vec4(0.0,0.0,0.0,1.0)");
    whole(n);
  });
});
