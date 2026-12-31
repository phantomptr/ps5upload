import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));

import type { ReportForm } from "./reportOutputs";
import { collectTitleRecords, titleNamedIn, titleRecordsLine, type TitleRecords } from "./titleRecords";

const form = (whatHappened: string) => ({ whatHappened, steps: "", doingOther: "" }) as ReportForm;
const answer: TitleRecords = {
  title_id: "PPSA99078",
  last_uninstall: { title_id: "PPSA99078", sony_rc: "0x80B21B02", outcome: "refused", at_ms: 1 },
  available: true,
  why: null,
  records: [
    { db: "app.db", source: "sqlite", tables: [{ table: "a", rows: 9, blank: 1, match: 1 }, { table: "b", rows: 9, blank: 0, match: 2 }] },
    { db: "appinfo.db", error: "missing" },
  ],
  truncated: false,
};
afterEach(() => vi.unstubAllGlobals());

describe("title records in a bug report", () => {
  it("asks about the title the person names, else the last failed uninstall", async () => {
    expect(titleNamedIn(form("can't delete ppsa99078, nor CUSA00001"))).toBe("PPSA99078");
    expect(titleNamedIn(form("can't delete it"))).toBeNull();
    const fetch = vi.fn(async (_url: string) => new Response(JSON.stringify(answer)));
    vi.stubGlobal("fetch", fetch);
    expect(await collectTitleRecords("192.0.2.1", form("PPSA99078"), 100)).toEqual(answer);
    expect(fetch.mock.calls[0][0]).toBe("http://engine/api/ps5/title-records?addr=192.0.2.1&title_id=PPSA99078");
    await collectTitleRecords("192.0.2.1", form("it"), 100);
    expect(fetch.mock.calls[1][0]).toBe("http://engine/api/ps5/title-records?addr=192.0.2.1");
  });

  it("is left out, not an error, when there is nothing to say", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    expect(await collectTitleRecords("192.0.2.1", form("PPSA99078"), 100)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...answer, title_id: null }))));
    expect(await collectTitleRecords("192.0.2.1", form(""), 100)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    expect(await collectTitleRecords("192.0.2.1", form(""), 100)).toBeNull();
    expect(titleRecordsLine(null)).toEqual([]);
  });

  it("is one line in the summary", () => {
    expect(titleRecordsLine(answer)).toEqual([
      "Records of PPSA99078: app.db 3 of its own, 1 without a title ID; appinfo.db missing; uninstall refused 0x80B21B02",
    ]);
    expect(titleRecordsLine({ ...answer, available: false, why: "helper_old", records: [], last_uninstall: null })).toEqual([
      "Records of PPSA99078: not available (helper_old)",
    ]);
  });
});
