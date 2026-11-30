import { describe, expect, it } from "vitest";

import { PayloadSendRefused } from "../api/ps5";
import { payloadSendRefusalText } from "./payloadSendRefusal";

describe("a refused payload send", () => {
  it("says why, by the engine's reason", () => {
    expect(payloadSendRefusalText(new PayloadSendRefused("pkg_install_busy"))).toContain("install");
    expect(payloadSendRefusalText(new PayloadSendRefused("helper_busy"))).toContain("transfer");
    expect(payloadSendRefusalText(new PayloadSendRefused("loader_busy"))).toContain("loader");
    // #990: a PS4 build or an old release of a payload, refused before it is sent.
    expect(payloadSendRefusalText(new PayloadSendRefused("payload_ps4_build"))).toContain("PS4 build");
    expect(payloadSendRefusalText(new PayloadSendRefused("payload_outdated"))).toContain("old release");
  });

  it("leaves any other error as it is", () => {
    expect(payloadSendRefusalText(new Error("connect failed"))).toBe("connect failed");
  });
});
