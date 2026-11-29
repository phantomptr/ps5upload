import { beforeEach, describe, expect, it } from "vitest";

import {
  HELPER_SETTLE_MS,
  helperSendUnsettled,
  loaderCheckHeld,
  noteSentAnyway,
  resetHelperSendGate,
  sendHelperOnce,
  sentAgoMs,
} from "./helperSendGate";

describe("a console is left alone while a helper is sent and just after (#1006)", () => {
  beforeEach(() => resetHelperSendGate());

  it("is unsettled during the send and for the settle window, then settled", async () => {
    const host = "192.168.1.20";
    expect(helperSendUnsettled(host)).toBe(false);
    let release!: () => void;
    const sending = sendHelperOnce(host, () => new Promise<void>((r) => (release = r)), { now: () => 1_000 });
    await new Promise((r) => setTimeout(r, 0));
    // Any spelling of the console, and whatever the clock says.
    expect(helperSendUnsettled("192.168.1.20:9120", 10 * HELPER_SETTLE_MS)).toBe(true);
    release();
    await sending;
    expect(helperSendUnsettled(host, 1_000 + HELPER_SETTLE_MS - 1)).toBe(true);
    expect(helperSendUnsettled(host, 1_000 + HELPER_SETTLE_MS)).toBe(false);
  });

  it("a send that failed before reaching the console leaves it settled", async () => {
    const host = "192.168.1.21";
    await expect(sendHelperOnce(host, () => Promise.reject(new Error("connect refused")))).rejects.toThrow();
    expect(helperSendUnsettled(host)).toBe(false);
    // One that broke after the loader took it counts as sent.
    noteSentAnyway(host, 5_000);
    expect(helperSendUnsettled(host, 6_000)).toBe(true);
  });

  it("holds back a check of the loader port only, and only for that console", () => {
    noteSentAnyway("192.168.1.22", 5_000);
    expect(loaderCheckHeld("192.168.1.22", 9021, 6_000)).toBe(true);
    expect(loaderCheckHeld("192.168.1.22", 9120, 6_000)).toBe(false);
    expect(loaderCheckHeld("192.168.1.23", 9021, 6_000)).toBe(false);
    expect(loaderCheckHeld("192.168.1.22", 9021, 5_000 + HELPER_SETTLE_MS)).toBe(false);
  });
});

describe("one helper send per console at a time", () => {
  beforeEach(() => resetHelperSendGate());

  it("a second send while one is running joins it instead of starting another helper", async () => {
    let sends = 0;
    let release!: () => void;
    const slow = () =>
      new Promise<void>((r) => {
        sends++;
        release = r;
      });
    const a = sendHelperOnce("192.168.1.10", slow);
    const b = sendHelperOnce("192.168.1.10:9021", slow);
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await a).toBe("sent");
    expect(await b).toBe("joined");
    expect(sends).toBe(1);
  });

  it("other consoles send on their own", async () => {
    let sends = 0;
    const quick = async () => {
      sends++;
    };
    await Promise.all([sendHelperOnce("192.168.1.10", quick), sendHelperOnce("192.168.1.11", quick)]);
    expect(sends).toBe(2);
  });

  it("remembers when a console was last sent a helper, and a failed send is not a send", async () => {
    expect(sentAgoMs("192.168.1.10")).toBeNull();
    await sendHelperOnce("192.168.1.10", async () => {});
    expect(sentAgoMs("192.168.1.10")).toBeLessThan(1000);
    await expect(
      sendHelperOnce("192.168.1.11", async () => {
        throw new Error("connect 9021 refused");
      }),
    ).rejects.toThrow("refused");
    expect(sentAgoMs("192.168.1.11")).toBeNull();
  });
});
