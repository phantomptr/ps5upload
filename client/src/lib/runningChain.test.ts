import { describe, expect, it } from "vitest";

import { runningChainPayloads } from "./runningChain";

describe("runningChainPayloads", () => {
  it("finds kstuff and ShadowMount+ under the names consoles really report", () => {
    // From a bug report's process list: the user's own autoloader had
    // already loaded both before the wizard ran.
    const found = runningChainPayloads([
      { name: "payload.elf", comm: "payload.elf" },
      { name: "kstuff.elf", comm: "kstuff.elf" },
      { name: "shadowmountplus.elf", comm: "shadowmountplus.elf" },
      { name: "SceShellUI", comm: "SceShellUI" },
    ]);
    expect([...found].sort()).toEqual(["kstuff", "shadowmount"]);
  });

  it("recognises other kstuff builds and ignores unrelated payloads", () => {
    expect(runningChainPayloads([{ name: "Kstuff-NG_v1.00.elf" }]).has("kstuff")).toBe(true);
    expect(runningChainPayloads([{ name: "x", comm: "kstuff-lite" }]).has("kstuff")).toBe(true);
    expect(
      runningChainPayloads([
        { name: "ps5upload.elf" },
        { name: "elfldr.elf" },
        { name: "pldmgr.elf" },
      ]).size,
    ).toBe(0);
  });

  it("counts HyperHEN's built-in ShadowMount+ engine, not HyperHEN itself", () => {
    // HyperHEN embeds ShadowMount+ and renames the process (PAYLOAD_NAME
    // "hyperhen_mount.elf"); its kstuff is HyperCore's kstuff.elf.
    const found = runningChainPayloads([
      { name: "hyperhen_mount.elf", comm: "hyperhen_mount.elf" },
      { name: "kstuff.elf" },
    ]);
    expect([...found].sort()).toEqual(["kstuff", "shadowmount"]);
    expect(
      runningChainPayloads([{ name: "HyperHEN.elf" }, { name: "hyperhen_elfldr.elf" }]).size,
    ).toBe(0);
  });

  it("counts nexHEN's daemon as a kstuff, since nexHEN loads one itself", () => {
    expect([...runningChainPayloads([{ name: "nexHEN Daemon", comm: "x" }])]).toEqual(["kstuff"]);
  });

  it("counts the embedded build under the name HyperHEN's docs give it", () => {
    expect([...runningChainPayloads([{ name: "hyperhen_automount.elf" }])]).toEqual(["shadowmount"]);
  });
});
