import { describe, expect, it } from "vitest";

import { kstuffLogEvidence } from "./kstuffLog";

// What a FW 13.60 console logged when kstuff-ng 1.02 was sent over a kstuff already loaded: it
// refused and exited, no kstuff process was left, and fake packages kept working.
const RESIDENT =
  "[ShellCore] unrelated\n" +
  "kstuff-ng: fpkg-resume: resident probe return=0x1\n" +
  "kstuff-ng: fpkg-resume: kstuff already resident; refusing to replace live core memory\n" +
  "<118>[SceShellCore] kstuff.elf calls exit() exit_value=1\n";
const PATCHED =
  "kstuff-ng: fpkg: Installing FPKG patch. Please wait...\n" +
  "kstuff-ng: fpkg: FPKG patch installed successfully.\n";

describe("kstuff's own lines in the kernel log", () => {
  it("are the evidence of a kstuff in the kernel", () => {
    expect(kstuffLogEvidence(RESIDENT)).toBe("resident");
    expect(kstuffLogEvidence(PATCHED)).toBe("patched");
    expect(kstuffLogEvidence(RESIDENT + PATCHED)).toBe("patched");
    expect(kstuffLogEvidence(PATCHED + RESIDENT)).toBe("patched");
    expect(kstuffLogEvidence("KSTUFF-NG: FPKG: FPKG PATCH INSTALLED SUCCESSFULLY.\r\n")).toBe("patched");
  });

  it("are nothing when absent, unrelated or a failure", () => {
    expect(kstuffLogEvidence("")).toBeNull();
    expect(kstuffLogEvidence(null)).toBeNull();
    expect(kstuffLogEvidence("pager: page already resident\nFPKG patch installed successfully\n")).toBeNull();
    expect(
      kstuffLogEvidence("kstuff-ng: fpkg: [!] FPKG patch does not support system firmware 0x13600000\n"),
    ).toBeNull();
  });
});
