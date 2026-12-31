import { describe, expect, it } from "vitest";

import siteCss from "../../../site/thanksSky.css?raw";
import siteHeart from "../../../site/starHeart.js?raw";
import siteList from "../../../site/supporters.json";
import supporters from "../data/supporters.json";
import { starsOf } from "./starHeart";
import heart from "./starHeart.js?raw";
import css from "./thanksSky.css?raw";

describe("the heart of stars", () => {
  it("has one star for everyone, none on top of another", () => {
    const stars = starsOf(supporters.names.length + supporters.anonymous);
    expect(stars).toHaveLength(supporters.names.length + supporters.anonymous);
    for (const [i, a] of stars.entries())
      for (const b of stars.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(0.5);
  });
  it("is the same on the website, which has the same names", () => {
    expect(heart.length).toBeGreaterThan(1000);
    expect(siteHeart).toBe(heart);
    expect(siteCss).toBe(css);
    expect(siteList).toEqual(supporters);
  });
});
