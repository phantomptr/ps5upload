import { describe, expect, it } from "vitest";

import { crashWords, newPayloadCrash, payloadCrashes } from "./payloadCrash";

/** As a console on firmware 11.00 printed it when the sign-in payload died (#990). */
const block = (procId: number, threadId: number, proc = "payload.elf") =>
  [
    "<118> EXEC /system/vsh/app/NPXS40112/eboot.bin [unspecified], vm#0, dmem#0 abi=native category=unknown <10065247 msec>",
    "#",
    "# A user thread receives a fatal signal",
    "#",
    "# signal: 4 (SIGILL)",
    `# thread ID: ${threadId}`,
    "# thread name: SceSpZeroConfMain",
    `# proc ID: ${procId}`,
    `# proc name: ${proc}`,
    "# reason: privileged instruction fault",
    "#",
    "# registers:",
    "# rax: 0000000000000000  rbx: 000000020001c000",
    "# rip: 0000000200001948  eflags: 00010246",
    "#",
    "<118>[SceShellCore] FMEM  18.4/  45.0   0.0/   0.0 ps5upload.elf",
  ].join("\n");

describe("payloadCrashes", () => {
  it("reads the signal and the reason of a payload that died at its start", () => {
    expect(payloadCrashes(block(118, 101306))).toEqual([
      { signal: "SIGILL", reason: "privileged instruction fault", procId: "118", threadId: "101306" },
    ]);
    expect(crashWords(payloadCrashes(block(118, 101306))[0])).toBe("SIGILL, privileged instruction fault");
  });

  it("leaves a crash of any other process alone", () => {
    expect(payloadCrashes(block(77, 100200, "eboot.bin"))).toEqual([]);
    expect(payloadCrashes(block(77, 100200, "ps5upload.elf"))).toEqual([]);
    // A name that only contains it is another process.
    expect(payloadCrashes(block(77, 100200, "my-payload.elf"))).toEqual([]);
  });

  it("finds nothing in a log without a crash, or in lines that only look like one", () => {
    expect(payloadCrashes("")).toEqual([]);
    expect(payloadCrashes("<118>[SceShellCore] FMEM  18.0/  31.0   0.0/   0.0 elfldr.elf\n")).toEqual([]);
    // The lines without the block they belong to.
    expect(payloadCrashes("# signal: 4 (SIGILL)\n# proc name: payload.elf\n")).toEqual([]);
    // A payload's own print of the same words is not a block.
    expect(payloadCrashes("[payload.elf] signal: 4 (SIGILL) proc name: payload.elf\n")).toEqual([]);
  });

  it("drops a block cut off before its process name", () => {
    const cut = block(118, 101306).split("\n").slice(0, 6).join("\n");
    expect(payloadCrashes(cut)).toEqual([]);
  });

  it("does not read past the end of a block into the next lines", () => {
    const text = [
      "# A user thread receives a fatal signal",
      "# signal: 11 (SIGSEGV)",
      "# proc ID: 5",
      "<118>[SceShellCore] something else",
      "# proc name: payload.elf",
    ].join("\n");
    expect(payloadCrashes(text)).toEqual([]);
  });

  it("reads lines that carry the log level tag, and a signal without a name", () => {
    const tagged = block(120, 102060)
      .split("\n")
      .map((l) => (l.startsWith("#") ? `<118>${l}` : l))
      .join("\r\n")
      .replace("signal: 4 (SIGILL)", "signal: 4");
    expect(payloadCrashes(tagged)).toEqual([
      { signal: "4", reason: "privileged instruction fault", procId: "120", threadId: "102060" },
    ]);
  });
});

describe("newPayloadCrash", () => {
  it("is the crash that appeared since the send", () => {
    expect(newPayloadCrash("", block(118, 101306))?.signal).toBe("SIGILL");
    expect(newPayloadCrash("<118>quiet\n", "<118>still quiet\n")).toBeNull();
  });

  it("does not count a crash that was already in the log before the send", () => {
    // A console whose log is not emptied by reading it: the earlier run's crash shows again.
    const earlier = block(118, 101306);
    expect(newPayloadCrash(earlier, earlier)).toBeNull();
    // This run's crash beside the old one is found.
    const both = `${earlier}\n${block(120, 102060)}`;
    expect(newPayloadCrash(earlier, both)).toMatchObject({ procId: "120", threadId: "102060" });
  });

  it("is not set off by another process crashing in the same window", () => {
    expect(newPayloadCrash("", block(90, 100900, "SceShellUI"))).toBeNull();
  });
});
