import { describe, expect, it } from "vitest";

import { judgePicked } from "./pickedPackage";

const T = "PPSA01234";
const header = (over: object = {}) => ({
  head: { content_id: `UP0000-${T}_00-ASTRO0000000000`, title: "Astro", title_id: T, category: "gp", app_ver: "01.004", ...over },
  total_size: 1024,
});

describe("an update file picked for a game", () => {
  it("is queued as this game's newer update", () => {
    const r = judgePicked("/dl/astro-patch.pkg", header(), T, "01.002");
    expect(r).toMatchObject({ ok: true, offer: { path: "/dl/astro-patch.pkg", name: "astro-patch.pkg", version: "01.004", category: "gp", size_bytes: 1024 } });
    // The PS5's version unknown, or the game not there: the install asks its own questions.
    expect(judgePicked("/dl/a.pkg", header(), T, null).ok).toBe(true);
    // Its ID only in the content ID.
    expect(judgePicked("C:\\dl\\a.pkg", header({ title_id: "" }), T, null)).toMatchObject({ ok: true, offer: { name: "a.pkg" } });
  });

  it("is refused, with which, for another game", () => {
    expect(judgePicked("/dl/a.pkg", header({ title_id: "CUSA00900", title: "Bloodborne" }), T, null)).toEqual({
      ok: false,
      why: "other-game",
      name: "Bloodborne · CUSA00900",
    });
    expect(judgePicked("/dl/a.pkg", {}, T, null)).toMatchObject({ ok: false, why: "other-game", name: "" });
  });

  it("is refused when the PS5 has it or a newer one, and the game itself is no update", () => {
    expect(judgePicked("/dl/a.pkg", header(), T, "01.004")).toMatchObject({ why: "not-newer", version: "01.004", have: "01.004" });
    expect(judgePicked("/dl/a.pkg", header(), T, "01.005")).toMatchObject({ why: "not-newer" });
    expect(judgePicked("/dl/a.pkg", header({ category: "gd" }), T, null)).toMatchObject({ why: "base" });
    // An add-on has no version to compare.
    expect(judgePicked("/dl/a.pkg", header({ category: "ac", app_ver: "01.000" }), T, "01.005").ok).toBe(true);
  });
});
