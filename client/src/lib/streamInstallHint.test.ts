import { describe, expect, it } from "vitest";

import { looksLikeConnectionError, streamInstallFailHelp } from "./streamInstallHint";

const failed = (over: Record<string, unknown> = {}) => ({
  status: "failed",
  sourceKind: "install",
  install: { via: "stream", source: "/Users/me/game.pkg" },
  error: "The PS5 declined the install.",
  ...over,
});

describe("streamInstallFailHelp", () => {
  it("offers Upload & install with a plain hint when the PS5 refused the package", () => {
    expect(streamInstallFailHelp(failed())).toEqual({ retryViaUpload: true, hint: true, firewall: false });
    expect(
      streamInstallFailHelp(failed({ error: "Another install is running on this PS5" })),
    ).toEqual({ retryViaUpload: true, hint: true, firewall: false });
  });

  it("names the firewall only when the error looks like a connection problem", () => {
    for (const error of [
      "The PS5 stopped fetching the package: connection reset by peer",
      "Timed out waiting for the PS5 to read the package",
      "install failed: 0x80B2116F",
      null,
    ]) {
      expect(streamInstallFailHelp(failed({ error })).firewall).toBe(true);
    }
    expect(looksLikeConnectionError("The PS5 declined the install.")).toBe(false);
    expect(looksLikeConnectionError("Not enough free space on the PS5")).toBe(false);
    expect(looksLikeConnectionError("Error 0x80B21121: the PS5 is not connected to a network.")).toBe(false);
  });

  it("leaves the hint to the unreachable-stream message, which already names the firewall", () => {
    const r = streamInstallFailHelp(
      failed({ error: "The PS5 never reached this computer to fetch the package." }),
    );
    expect(r).toEqual({ retryViaUpload: true, hint: false, firewall: false });
  });

  it("offers nothing for a saved-server stream, a staged install or a row that did not fail", () => {
    const none = { retryViaUpload: false, hint: false, firewall: false };
    expect(streamInstallFailHelp(failed({ install: { via: "stream", source: "remote://nas1/games/game.pkg" } }))).toEqual(none);
    expect(streamInstallFailHelp(failed({ install: { via: "library", source: "/data/pkg/game.pkg" } }))).toEqual(none);
    expect(streamInstallFailHelp(failed({ status: "running" }))).toEqual(none);
    expect(streamInstallFailHelp(failed({ sourceKind: "file" }))).toEqual(none);
  });
});
