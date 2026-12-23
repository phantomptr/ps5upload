import { describe, expect, it } from "vitest";
import { gameOfWork, workName } from "./gameOfWork";

const games = [
  { game_id: "PPSA90001", title: "Copper Canyon" },
  { game_id: "PPSA90002", title: "Copper Canyon II" },
  { game_id: "CUSA90003", title: "Go" },
];
const of = (...texts: Array<string | null | undefined>) => gameOfWork(texts, games)?.game_id ?? null;

describe("the game a job is about", () => {
  it("goes by the title ID wherever it stands", () => {
    expect(of("Update", "/data/games/ppsa90002-app/eboot.bin")).toBe("PPSA90002");
    expect(of("EP0001-CUSA90003_00-X.pkg")).toBe("CUSA90003");
  });

  it("goes by the name, without the file's ending and brackets", () => {
    expect(of("Copper Canyon.pkg")).toBe("PPSA90001");
    expect(of("Copper_Canyon (update 01.002).pkg.001")).toBe("PPSA90001");
    expect(of(null, "/mnt/usb0/Copper Canyon.exfat")).toBe("PPSA90001");
  });

  it("takes the longest name that fits, so a sequel is not its first part", () => {
    expect(of("Copper Canyon II update.pkg")).toBe("PPSA90002");
  });

  it("does not guess", () => {
    expect(of("Copper.pkg")).toBeNull();
    expect(of("go karts.zip")).toBeNull();
    expect(of("Go.pkg")).toBe("CUSA90003");
    expect(of("PPSA12345.pkg")).toBeNull();
    expect(of(undefined, "")).toBeNull();
  });

  it("reads a Windows path too", () => {
    expect(workName("D:\\Games\\Copper Canyon [PS5].exfat")).toBe("copper canyon");
  });
});
