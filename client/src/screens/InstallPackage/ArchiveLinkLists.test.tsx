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
  });
});
