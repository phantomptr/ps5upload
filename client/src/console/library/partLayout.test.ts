// @vitest-environment node
// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
// @ts-expect-error -- as above.
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import { describe, expect, it } from "vitest";

/** From disk: Vitest turns a CSS import into an empty string. */
const CSS: string = readFileSync(fileURLToPath(new URL("../console.css", import.meta.url)), "utf8");

/** The declarations of `selector`'s first top-level rule (outside any @media). */
function decls(selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  let found = false;
  postcss.parse(CSS).each((n) => {
    if (found || n.type !== "rule" || n.selector !== selector) return;
    found = true;
    n.walkDecls((d) => {
      out[d.prop] = d.value;
    });
  });
  expect(found).toBe(true);
  return out;
}

describe("a part row in a game's library page (#1096)", () => {
  it("puts its buttons under the text when they do not fit beside it", () => {
    // On the TV, five buttons beside a long name took the whole row and the name wrapped one
    // letter per line. The row wraps, the text keeps a usable width, the buttons may shrink.
    expect(decls(".cw-libpart")["flex-wrap"]).toBe("wrap");
    const text = decls(".cw-libpart-text");
    expect(text["min-width"]).toBe("min(16rem, 100%)");
    expect(text.flex).toBe("1 1 16rem");
    const actions = decls(".cw-libpart-actions");
    expect(actions.flex).not.toBe("none");
    expect(actions["max-width"]).toBe("100%");
    expect(actions["flex-wrap"]).toBe("wrap");
  });
});
