import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Trophy, TrophyView } from "../../api/trophies";
import { TrophiesView, trophyOrder } from "./TrophiesCard";

const t = (id: string, over: Partial<Trophy> = {}): Trophy => ({
  id,
  grade: "bronze",
  hidden: false,
  name: `Name ${id}`,
  detail: `Detail ${id}`,
  earned: false,
  earned_at: null,
  ...over,
});
const view = (trophies: Trophy[], over: Partial<TrophyView> = {}, known = true): TrophyView => ({
  sets: [
    { set: "NPWR41319_00", name: "Astro", trophies, earned: trophies.filter((x) => x.earned).length, progress_known: known },
  ],
  users: ["1234abcd"],
  user: "1234abcd",
  ...over,
});
const html = (v: TrophyView, names = [] as { uid: number; uid_hex: string; username: string }[]) =>
  renderToStaticMarkup(<TrophiesView view={v} host="192.168.1.50" names={names} onUser={() => {}} />);

describe("the trophies card", () => {
  it("counts, and shows the last earned one first", () => {
    const list = [t("0000", { grade: "platinum" }), t("0001", { earned: true, earned_at: 100 }), t("0002", { earned: true, earned_at: 900 })];
    expect(trophyOrder(list).map((x) => x.id)).toEqual(["0002", "0001", "0000"]);
    const h = html(view(list));
    expect(h).toContain('data-testid="trophies-card"');
    expect(h).toContain("2 of 3 earned");
    expect(h).toContain("Bronze 2/2");
    expect(h).toContain("Platinum 0/1");
  });

  it("keeps a hidden trophy's name and picture back until it is earned or asked for", () => {
    const h = html(view([t("0001", { hidden: true })]));
    expect(h).toContain("Hidden trophy");
    expect(h).not.toContain("Name 0001");
    expect(h).not.toContain("Detail 0001");
    expect(h).not.toContain("trophies/icon");
    expect(html(view([t("0001", { hidden: true, earned: true, earned_at: 5 })]))).toContain("Name 0001");
  });

  it("says nothing about earned ones when the progress couldn't be read", () => {
    const h = html(view([t("0001")], {}, false));
    expect(h).toContain('data-testid="trophy-unknown"');
    expect(h).not.toContain("0 of 1");
  });

  it("shows five and offers the rest", () => {
    const h = html(view(["1", "2", "3", "4", "5", "6"].map((n) => t(`000${n}`))));
    expect(h.match(/data-testid="trophy"/g)).toHaveLength(5);
    expect(h).toContain("Show all 6");
  });

  it("offers the users by name only when there are several", () => {
    expect(html(view([t("0001")]))).not.toContain("Whose trophies");
    const h = html(view([t("0001")], { users: ["1234abcd", "9234abcd"], user: "9234abcd" }), [
      { uid: 0x9234abcd | 0, uid_hex: "0x9234ABCD", username: "Kim" },
    ]);
    expect(h).toContain("Whose trophies");
    expect(h).toContain("Kim");
  });
});
