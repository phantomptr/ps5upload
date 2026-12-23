import { beforeEach, describe, expect, it, vi } from "vitest";
import { fsReadPreview, processList } from "../api/ps5";
import { nexhenFanTarget, readNexhenFanTarget } from "./nexhenFan";

vi.mock("../api/ps5", () => ({ fsReadPreview: vi.fn(), processList: vi.fn() }));

describe("nexhenFanTarget", () => {
  const ini = (general: string) =>
    `[toolbox]\nfan          = false\n\n[general]\n${general}\nmounts.external   = false\n\n[general.debug]\nfan.target = 70\n`;

  it("reads fan.target from [general] only", () => {
    expect(nexhenFanTarget(ini("fan.target        = 65\nfan.stock         = 91"))).toBe(65);
  });

  it("treats 0, a missing key or a non-number as no target", () => {
    expect(nexhenFanTarget(ini("fan.target        = 0"))).toBeNull();
    expect(nexhenFanTarget(ini("fan.stock = 91"))).toBeNull();
    expect(nexhenFanTarget(ini("fan.target = off"))).toBeNull();
    expect(nexhenFanTarget("")).toBeNull();
  });

  it("copes with Windows line ends and comments", () => {
    expect(nexhenFanTarget("[general]\r\n; set by the toolbox\r\nfan.target = 72 ; °C\r\n")).toBe(72);
  });
});

describe("readNexhenFanTarget", () => {
  const running = (...names: string[]) =>
    vi.mocked(processList).mockResolvedValue({ processes: names.map((name) => ({ name })), truncated: false } as never);

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(fsReadPreview).mockResolvedValue({ base64: btoa("[general]\nfan.target = 65\n") } as never);
  });

  it("asks the process list whether nexHEN runs, never its file in /system_tmp (the helper refuses it)", async () => {
    running("SceShellCore", "nexHEN Daemon");
    await expect(readNexhenFanTarget("ps5:9120")).resolves.toBe(65);
    expect(vi.mocked(fsReadPreview).mock.calls.map((c) => c[1])).toEqual(["/data/nexHEN/config.ini"]);
  });

  it("is nothing when nexHEN does not run, even with a target left in its file", async () => {
    running("SceShellCore");
    await expect(readNexhenFanTarget("ps5:9120")).resolves.toBeNull();
    expect(fsReadPreview).not.toHaveBeenCalled();
  });

  it("is nothing when the helper does not answer", async () => {
    vi.mocked(processList).mockRejectedValue(new Error("offline"));
    await expect(readNexhenFanTarget("ps5:9120")).resolves.toBeNull();
  });
});
