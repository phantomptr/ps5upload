import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { Lines } from "./PathCheck";
import { healthProblems } from "../../state/health";
import type { Translator } from "../../state/lang";
import type { HealthReport } from "../../api/ps5";

const tr: Translator = ((_k: string, a?: unknown, b?: string) => (typeof a === "string" ? a : (b ?? ""))) as Translator;
const NOT_CHECKED = "not checked: a helper is being sent or is still starting";

describe("checks held back while a helper is sent or starts (#1006)", () => {
  it("the Connection check says the loader was not checked, not that it gave no answer", () => {
    const html = renderToStaticMarkup(
      <Lines
        tr={tr}
        checks={[
          { port: 9021, open: false, checked: false, error: NOT_CHECKED },
          { port: 9120, open: false, error: "connect refused" },
        ]}
      />,
    );
    expect(html).toContain("not checked while the helper starts");
    expect(html.match(/no answer/g)).toHaveLength(1);
  });

  it("Home's health line does not list a loader that was not checked", () => {
    const report = {
      checks: [{ id: "loader_port", status: "skip", title: "PS5 payload loader (port 9021)", detail: "Not checked" }],
    } as unknown as HealthReport;
    expect(healthProblems(report)).toEqual([]);
  });
});
