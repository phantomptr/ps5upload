import { afterEach, describe, expect, it, vi } from "vitest";

import { installAndroidWidget, widgetConfig } from "./androidWidget";
import { useRosterStore, type PS5Profile } from "../state/roster";

const profile = (id: string, name: string, host: string): PS5Profile => ({
  id,
  name,
  host,
  wake_credential: "secret-credential",
});

afterEach(() => {
  vi.unstubAllGlobals();
  useRosterStore.setState({ profiles: [] });
});

describe("the Android home screen widget", () => {
  it("gets the first three consoles by name and address, and nothing else about them", () => {
    const json = widgetConfig([
      profile("1", " Living room ", "192.168.1.10:9113"),
      profile("2", "The same one", "192.168.1.10"),
      profile("3", "", "192.168.1.11"),
      profile("4", "No address", " "),
      profile("5", "Three", "192.168.1.12"),
      profile("6", "Four", "192.168.1.13"),
    ]);
    expect(JSON.parse(json).consoles).toEqual([
      { name: "Living room", host: "192.168.1.10" },
      { name: "192.168.1.11", host: "192.168.1.11" },
      { name: "Three", host: "192.168.1.12" },
    ]);
    expect(json).not.toContain("secret");
    expect(Object.keys(JSON.parse(json).words)).toEqual(["on", "rest", "off", "none"]);
  });

  it("is told of a change once, and does nothing without the bridge", () => {
    vi.stubGlobal("window", {});
    installAndroidWidget()();
    const set = vi.fn();
    vi.stubGlobal("window", { PS5UploadWidget: { set } });
    const stop = installAndroidWidget();
    expect(set).toHaveBeenCalledTimes(1);
    useRosterStore.setState({ profiles: [profile("1", "Den", "192.168.1.10")] });
    useRosterStore.setState({ profiles: [{ ...profile("1", "Den", "192.168.1.10"), last_seen_at: 5 }] });
    expect(set).toHaveBeenCalledTimes(2);
    stop();
    useRosterStore.setState({ profiles: [] });
    expect(set).toHaveBeenCalledTimes(2);
  });
});
