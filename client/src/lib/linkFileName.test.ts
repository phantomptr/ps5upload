import { describe, expect, it } from "vitest";

import linkExtractRs from "../../../engine/crates/ps5upload-engine/src/link_extract.rs?raw";

import { FILE_TYPES, isFileName, suggestedFileName } from "./linkFileName";

const name = (url: string) => suggestedFileName(new URL(url));

describe("suggestedFileName", () => {
  it("takes the file name at the end of the path, or before a final download", () => {
    expect(name("https://sourceforge.net/projects/x/files/7-Zip/23.01/7z2301-x64.exe/download")).toBe("7z2301-x64.exe");
    expect(name("https://files.test/files/other%20tool.7z/%64ownload?token=a%2Bb")).toBe("other tool.7z");
    expect(name("http://files.example.com/my%20notes.txt")).toBe("my notes.txt");
    expect(name("https://files.example.com/C++%20Primer.pdf")).toBe("C++ Primer.pdf");
  });

  it("falls back to the last segment as it is", () => {
    expect(name("https://www.linkedin.com/company/sourceforge.net")).toBe("sourceforge.net");
    expect(name("https://www.mediafire.com/file/key/test.txt/file")).toBe("file");
    expect(name("https://host.test/share/abc")).toBe("abc");
    expect(name("https://host.test/get/abc/")).toBe("");
    expect(suggestedFileName(null)).toBe("");
  });
});

describe("isFileName", () => {
  it("accepts the engine's file types and split parts only", () => {
    expect(isFileName("game.pkg")).toBe(true);
    expect(isFileName("Game.ISO")).toBe(true);
    expect(isFileName("game.7z.001")).toBe(true);
    expect(isFileName("game.r00")).toBe(true);
    expect(isFileName("sourceforge.net")).toBe(false);
    expect(isFileName("logo.png")).toBe(false);
    expect(isFileName("llvmorg-18.1.8")).toBe(false);
    expect(isFileName("index.php")).toBe(false);
    expect(isFileName(".zip")).toBe(false);
  });

  it("matches FILE_TYPES in engine link_extract.rs", () => {
    const block = linkExtractRs.match(/const FILE_TYPES:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
    expect(block).not.toBeNull();
    const engineTypes = [...block![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(engineTypes.length).toBeGreaterThan(0);
    expect([...FILE_TYPES].sort()).toEqual([...new Set(engineTypes)].sort());
  });
});
