import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { DumpJob } from "../../state/appDump";
import { DumpJobRow } from "./DumpThisGame";

const job: DumpJob = {
  id: 1,
  host: "192.168.0.3",
  name: "Game",
  req: { titleId: "PPSA01234", dest: "", decrypt: false, fself: false, dlc: true, toComputer: "/dumps" },
  state: "running",
  done: 100,
  total: 100,
  copying: true,
};
const row = (j: DumpJob) => renderToStaticMarkup(<MemoryRouter><DumpJobRow job={j} /></MemoryRouter>);

describe("a dump to this computer", () => {
  it("says that this computer still saves what has arrived", () => {
    expect(row(job)).not.toContain("dump-saving");
    const html = row({ ...job, saving: { left: 30, total: 90 } });
    expect(html).toContain("Saving on this computer… 30 of 90 files left");
    expect(html).not.toContain("on the console");
  });
});
