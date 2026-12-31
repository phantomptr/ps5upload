import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));
vi.mock("../../api/ps5", () => ({ fetchVolumes: vi.fn(async () => []) }));
const roster = vi.hoisted(() => ({ profiles: [] as { name: string; host: string }[] }));
vi.mock("../../state/roster", () => ({ useRosterStore: (pick: (s: typeof roster) => unknown) => pick(roster) }));

import { isOnThisComputer, parseConsoleFilePath, consoleFilePath } from "../../lib/remotePath";
import { queueArtSourcePath } from "../../lib/queueArt";
import { InstallOnConsoleDialog, offersInstallElsewhere } from "./InstallOnConsoleDialog";

const file = (name: string) => ({ name, kind: "file", size: 5 });

describe("Files: Install on another console", () => {
  const entries = [
    ...["Game.pkg", "Big_0.pkg", "Big_1.pkg", "Set.pkg", "Set.pkg.0", "Cut.pkg.001", "notes.txt"].map(file),
    { name: "Folder.pkg", kind: "dir", size: 0 },
  ];
  const offered = (consoles: number) =>
    entries.filter((e) => offersInstallElsewhere(e, entries, consoles)).map((e) => e.name);

  it("is in the menu of a package and of the first of its parts, nothing else", () => {
    expect(offered(1)).toEqual(["Game.pkg", "Big_0.pkg", "Set.pkg"]);
  });

  it("is not there with only one PS5", () => {
    expect(offered(0)).toEqual([]);
  });
});

describe("the dialog", () => {
  beforeEach(() => {
    roster.profiles = [
      { name: "Pro", host: "192.0.2.10" },
      { name: "Living room", host: "192.0.2.11:9114" },
      { name: "Bedroom", host: "192.0.2.12" },
    ];
  });
  const html = () =>
    renderToStaticMarkup(
      <InstallOnConsoleDialog fromHost="192.0.2.10" name="Game.pkg" size={5} onCancel={() => {}} onConfirm={() => {}} />,
    );

  it("offers every PS5 but the one the package is on, and asks for no folder", () => {
    const h = html();
    expect(h).toContain("Living room");
    expect(h).toContain("Bedroom");
    expect(h).not.toContain("192.0.2.10");
    expect((h.match(/role="radio"/g) ?? []).length).toBe(2);
    expect(h).not.toContain("send-console-dest");
  });

  it("says that nothing is copied and that this computer has to stay on", () => {
    expect(html()).toContain("Nothing is copied first, and the package stays here");
    expect(html()).toContain("Leave both PS5s and this computer on");
  });

  it("starts nothing before the picked PS5 has answered", () => {
    expect(html()).toMatch(/<button[^>]*disabled=""[^>]*data-testid="install-console-confirm"/);
  });
});

describe("a file named with its PS5", () => {
  it("keeps the path as it is there, and is no file of this computer", () => {
    const p = consoleFilePath("192.0.2.10", "/data/50% off #1.pkg");
    expect(parseConsoleFilePath(p)).toEqual({ console: "192.0.2.10", path: "/data/50% off #1.pkg" });
    expect(parseConsoleFilePath("/data/a.pkg")).toBeNull();
    expect(isOnThisComputer(p)).toBe(false);
    expect(isOnThisComputer("/home/a.pkg")).toBe(true);
    // The queue row doesn't read its picture as from a file here.
    expect(queueArtSourcePath({ sourceKind: "install", sourcePath: "x", install: { via: "stream", source: p } })).toBeNull();
  });
});
