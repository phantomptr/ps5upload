import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));

import type { BackportInfo } from "../../api/fpkg";
import {
  DeleteSourceOption,
  FreeArchiveOption,
  RemoveBackportOption,
  backportNotNeeded,
  backportRefusal,
  deleteSourceRefusal,
} from "./SourceOptions";

const backport: BackportInfo = {
  libraries: ["fakelib/libSceAgc.sprx", "fakelib2/libSceGnm.sprx"],
  emulators: [
    { path: "fakelib/libSceAmpr.sprx", name: "AMPR" },
    { path: "fakelib2/libSceAmpr.sprx", name: "AMPR" },
    { path: "fakelib/libSceGameUpdate.sprx", name: "DLC" },
  ],
};

describe("Leave out the backport", () => {
  it("says how many libraries go and which emulators stay", () => {
    const html = renderToStaticMarkup(
      <RemoveBackportOption backport={backport} unpacks={false} checked onChange={() => {}} />,
    );
    expect(html).toContain("Leave out the backport (fakelib/)");
    expect(html).toContain("Leaves the 2 backport libraries");
    // Each kind of emulator once.
    expect(html).toContain("Emulators in fakelib are kept: AMPR, DLC.");
    expect(html).toContain('aria-checked="true"');
    expect(html).not.toContain("remove-backport-blocked");
    expect(html).not.toContain("remove-backport-packed");
  });

  it("is off and says why when the backport changed the game", () => {
    const blocked = { ...backport, blocked: "eboot.bin's SDK 9.00 is lower than param.json's sdkVersion 12.00" };
    expect(backportRefusal(blocked, true)).toBe("blocked");
    const html = renderToStaticMarkup(
      <RemoveBackportOption backport={blocked} unpacks checked onChange={() => {}} />,
    );
    expect(html).toContain("Not available for this game: eboot.bin");
    // Ticked before the reason was known, it is still not on.
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain("disabled");
  });

  it("needs new zstd packs for a game that is in packs", () => {
    const packed = { ...backport, packed: "lz4" as const };
    expect(backportRefusal(packed, false)).toBe("packed");
    expect(backportRefusal(packed, true)).toBe(null);
    expect(backportRefusal(backport, false)).toBe(null);
    const off = renderToStaticMarkup(
      <RemoveBackportOption backport={packed} unpacks={false} checked={false} onChange={() => {}} />,
    );
    expect(off).toContain("Turn on zstd asset packs");
    const on = renderToStaticMarkup(
      <RemoveBackportOption backport={packed} unpacks checked onChange={() => {}} />,
    );
    expect(on).not.toContain("Turn on zstd asset packs");
    expect(on).toContain('aria-checked="true"');
  });

  it("is not needed on a PS5 at or above the game's own firmware, and unknown either way is no", () => {
    const needs = { ...backport, needs_firmware: "10.20" };
    expect(backportNotNeeded(needs, "13.20")).toBe(true);
    expect(backportNotNeeded(needs, "10.20")).toBe(true);
    expect(backportNotNeeded(needs, "10.01")).toBe(false);
    expect(backportNotNeeded(needs, "9.60")).toBe(false);
    expect(backportNotNeeded({ ...backport, needs_firmware: "9.00" }, "13.20")).toBe(true);
    // Either side unknown: the backport stays unless the user leaves it out.
    expect(backportNotNeeded(needs, null)).toBe(false);
    expect(backportNotNeeded(needs, undefined)).toBe(false);
    expect(backportNotNeeded(backport, "13.20")).toBe(false);
    expect(backportNotNeeded({ ...backport, needs_firmware: "0x1020" }, "13.20")).toBe(false);
  });

  it("says why it is on when this PS5 doesn't need the backport", () => {
    const html = renderToStaticMarkup(
      <RemoveBackportOption backport={backport} unpacks={false} checked notNeeded onChange={() => {}} />,
    );
    expect(html).toContain("This PS5 is new enough for this game, so the backport isn&#x27;t needed");
    expect(html).toContain("some backport libraries stop saving from working");
    const plain = renderToStaticMarkup(
      <RemoveBackportOption backport={backport} unpacks={false} checked={false} onChange={() => {}} />,
    );
    expect(plain).not.toContain("remove-backport-not-needed");
    // A backport that can't go says why, not that it isn't needed.
    const blocked = renderToStaticMarkup(
      <RemoveBackportOption backport={{ ...backport, blocked: "lowered" }} unpacks={false} checked notNeeded onChange={() => {}} />,
    );
    expect(blocked).not.toContain("remove-backport-not-needed");
  });
});

describe("Move the source to the Trash once the output is verified", () => {
  const free = { archive: false, merge: false, elsewhere: false };

  it("is refused for a source or an output that is not on this computer, an archive and a merge", () => {
    expect(deleteSourceRefusal(free)).toBe(null);
    expect(deleteSourceRefusal({ ...free, engineReason: "the source is on a PS5 or a server" })).toEqual({
      kind: "engine",
      reason: "the source is on a PS5 or a server",
    });
    expect(deleteSourceRefusal({ ...free, archive: true })).toEqual({ kind: "archive" });
    expect(deleteSourceRefusal({ ...free, merge: true })).toEqual({ kind: "merge" });
    expect(deleteSourceRefusal({ ...free, elsewhere: true })).toEqual({ kind: "elsewhere" });
    // The engine's reason comes first: it holds whatever is made.
    expect(deleteSourceRefusal({ engineReason: "no Trash", archive: true, merge: true, elsewhere: true })).toEqual({
      kind: "engine",
      reason: "no Trash",
    });
  });

  it("is off until ticked, and names the path once it is on", () => {
    const off = renderToStaticMarkup(
      <DeleteSourceOption path="/games/PPSA1-app" refusal={null} checked={false} onChange={() => {}} />,
    );
    expect(off).toContain("Move the source to the Trash once the output is verified");
    expect(off).toContain("games in the queue are never removed");
    expect(off).toContain('aria-checked="false"');
    expect(off).not.toContain("delete-source-path");
    const on = renderToStaticMarkup(
      <DeleteSourceOption path="/games/PPSA1-app" refusal={null} checked onChange={() => {}} />,
    );
    expect(on).toContain('aria-checked="true"');
    expect(on).toContain("Will be moved to the Trash: /games/PPSA1-app");
  });

  it("cannot be on while something is in the way, and says what", () => {
    const refused = (refusal: Parameters<typeof DeleteSourceOption>[0]["refusal"]) =>
      renderToStaticMarkup(<DeleteSourceOption path="/g" refusal={refusal} checked onChange={() => {}} />);
    for (const [refusal, text] of [
      [{ kind: "engine", reason: "this engine has no Trash" }, "Not available: this engine has no Trash"],
      [{ kind: "archive" }, "Not available for an archive"],
      [{ kind: "merge" }, "there are two sources"],
      [{ kind: "elsewhere" }, "saved straight to the PS5 or a server"],
    ] as const) {
      const html = refused(refusal);
      expect(html).toContain(text);
      // Ticked before, it is still not on, and no path is promised.
      expect(html).toContain('aria-checked="false"');
      expect(html).not.toContain("delete-source-path");
    }
  });
});

describe("Free the archive's space while it unpacks", () => {
  it("is off until it is turned on, and marked as dangerous with what is lost", () => {
    const html = renderToStaticMarkup(
      <FreeArchiveOption source="/dl/Game.zip" outputDir="/out" kind="pkg" checked={false} onChange={() => {}} />,
    );
    expect(html).toContain("Free the archive&#x27;s space while it unpacks");
    expect(html).toContain("free-archive-danger");
    expect(html).toContain("Dangerous");
    expect(html).toContain("can&#x27;t be brought back");
    expect(html).toContain("you keep only what was unpacked so far");
    expect(html).toContain('aria-checked="false"');
    // Nothing says it will go until it was asked for and checked.
    expect(html).not.toContain("free-archive-path");
  });

  it("shows as on for the archive the user said yes for", () => {
    const html = renderToStaticMarkup(
      <FreeArchiveOption source="/dl/Game.zip" outputDir="/out" kind="pkg" checked onChange={() => {}} />,
    );
    expect(html).toContain('aria-checked="true"');
  });
});
