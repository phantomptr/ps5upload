import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MomentPicture, MomentWords } from "./SaveMoment";
import type { SaveMoment } from "../../api/saveBackup";

const NAME = `${"0a".repeat(16)}.jpg`;
const moment: SaveMoment = {
  words: "Slot 1 [Auto] Find Clank · Follow the Phantom",
  saved_at: 1,
  play_secs: 5400,
  picture: NAME,
  screenshot: true,
};
const picture = (m?: SaveMoment) => renderToStaticMarkup(<MomentPicture moment={m} when="Dec 22, 01:02" />);
const words = (m?: SaveMoment) => renderToStaticMarkup(<MomentWords moment={m} />);

describe("a backup's moment", () => {
  it("shows the game's words, the play time and the picture", () => {
    expect(words(moment)).toContain("Slot 1 [Auto] Find Clank · Follow the Phantom");
    expect(words(moment)).toContain("Played 1h 30m by then");
    expect(picture(moment)).toContain(`/api/save-backup/picture?name=${NAME}`);
    expect(picture(moment)).toContain('aria-label="Screenshot from around Dec 22, 01:02"');
    expect(picture({ ...moment, screenshot: false })).toContain("picture, Dec 22, 01:02");
  });

  it("shows only what there is: nothing for an older backup", () => {
    expect([picture(undefined), words(undefined)]).toEqual(["", ""]);
    expect(picture({ words: "x", saved_at: 1 })).toBe("");
    expect(words({ picture: NAME, saved_at: 1 })).toBe("");
    expect(words({ words: "Chapter 3", saved_at: 1 })).not.toContain("Played");
  });
});
