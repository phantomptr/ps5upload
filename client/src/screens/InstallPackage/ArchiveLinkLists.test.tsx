import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { ArchiveLinkList } from "../../api/archiveLinks";
import { ArchiveLinkListView } from "./ArchiveLinkLists";

const base: ArchiveLinkList = {
  id: "l1",
  console: "10.0.0.5",
  added_at_ms: 0,
  install: true,
  state: "failed",
  active: false,
  code: null,
  first_archive: null,
  links: [
    { id: "a", name: "G.part1.rar", path: "/dl/G.part1.rar", status: "done", written: 9, total: 9, error: null },
    { id: "b", name: null, path: null, status: "failed", written: 0, total: 0, error: "files.example: refused" },
  ],
  units: [],
};
const view = (l: ArchiveLinkList) =>
  renderToStaticMarkup(<ArchiveLinkListView list={l} run={() => {}} onOpen={() => {}} />);

describe("a list of links", () => {
  it("names every file, says what failed, and offers Retry for it", () => {
    const html = view(base);
    expect(html).toContain("G.part1.rar");
    expect(html).toContain("files.example: refused");
    expect(html).toContain('aria-label="Retry: File 2"');
    expect(html).not.toContain('aria-label="Retry: G.part1.rar"');
  });

  it("says which package the PS5 did not confirm, instead of Done", () => {
    const unit = {
      id: "u1",
      name: "G.part1.rar",
      status: "done" as const,
      stage: "" as const,
      dest: null,
      done_bytes: 0,
      total_bytes: 0,
      packages: [
        { name: "game.pkg", status: "done" as const, message: null },
        { name: "update.pkg", status: "unverified" as const, message: "Check on the PS5." },
      ],
      error: null,
      code: null,
    };
    const ok = { ...base, state: "done" as const, links: [base.links[0]] };
    const html = view({ ...ok, units: [unit] });
    expect(html).toContain("update.pkg: Check on the PS5.");
    expect(html).toContain("install accepted; verify on PS5");
    expect(html).not.toMatch(/role="status">Done</);
    // Confirmed: Done, and no such line.
    const sure = view({ ...ok, units: [{ ...unit, packages: [unit.packages[0]] }] });
    expect(sure).toMatch(/role="status">Done</);
    expect(sure).not.toContain("archive-package-unverified");
  });

  it("says in the app's own words what is wrong with a package in parts", () => {
    const unit = {
      id: "u1", name: "G.part1.rar", status: "failed" as const, stage: "install" as const, dest: null,
      done_bytes: 0, total_bytes: 0, packages: [], error: "pkg_part_missing: Game_2.pkg", code: "not_installed",
    };
    const html = view({ ...base, links: [base.links[0]], units: [unit] });
    expect(html).toContain("A part of this package is missing: Game_2.pkg");
    expect(html).not.toContain("pkg_part_missing");
  });

  it("says that an unfinished download is kept, while there is one", () => {
    const stopped = { ...base.links[1], status: "cancelled" as const, error: null, written: 4096, total: 9000 };
    const html = view({ ...base, state: "cancelled", links: [base.links[0], stopped] });
    expect(html).toContain("archive-partial-kept");
    expect(html).toContain("Retry goes on from there");
    // Nothing had arrived, or the list is still being worked on: nothing to say.
    expect(view(base)).not.toContain("archive-partial-kept");
    expect(view({ ...base, state: "running", active: true, links: [base.links[0], stopped] })).not.toContain(
      "archive-partial-kept",
    );
  });

  it("opens the archive when the links were only downloaded", () => {
    const done = { ...base, state: "done" as const, first_archive: "/dl/G.part1.rar" };
    expect(view({ ...done, install: false })).toContain("Choose packages");
    expect(view(done)).not.toContain("Choose packages");
  });

  it("asks for the password an archive needs", () => {
    const unit = {
      id: "u", name: "G.part1.rar", status: "needs_password" as const, stage: "unpack" as const, dest: null,
      done_bytes: 0, total_bytes: 0, packages: [], error: null, code: "rar_password_wrong",
    };
    const html = view({ ...base, state: "needs_password", units: [unit] });
    expect(html).toContain("That password was wrong");
    expect(html).toContain('type="password"');
    // An update in another archive waits for this one, which may have its game. Without the
    // password, the way on is to take this archive out.
    expect(html).toContain('aria-label="Cancel: Packages from G.part1.rar"');
  });
});
