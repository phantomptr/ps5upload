import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { pairingStatus } from "../api/ava1";
import type { DataFolderProblem } from "../lib/dataFolder";
import { DataFolderBannerView } from "./DataFolderBanner";

const command = "docker run --rm --user 0 --volumes-from ps5upload alpine chown -R 1000:1000 /data/.ps5upload";
const problem: DataFolderProblem = {
  dir: "/data/.ps5upload",
  owner: "65532:65532",
  user: "1000:1000",
  error: "Permission denied (os error 13)",
  command,
  restart: false,
};
const view = (p: DataFolderProblem | null) => renderToStaticMarkup(<DataFolderBannerView problem={p} />);

describe("the data folder can't be written", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("names the folder, its owner, the user, and the command", () => {
    const html = view(problem);
    for (const part of ["/data/.ps5upload", "65532:65532", "1000:1000", command]) expect(html).toContain(part);
  });

  it("asks only for a restart once the folder is repaired", () => {
    const html = view({ ...problem, command: null, restart: true });
    expect(html).toContain("Restart PS5Upload");
    expect(html).not.toContain("docker");
  });

  it("shows nothing when all is well", () => {
    expect(view(null)).toBe("");
  });

  it("is what a failed pairing says", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ state: "none", error: "raw", code: "data_folder", data_folder: problem }),
          { status: 503 },
        ),
      ),
    );
    await expect(pairingStatus("192.0.2.1")).rejects.toThrow(/data folder.*65532:65532.*chown/s);
  });
});
