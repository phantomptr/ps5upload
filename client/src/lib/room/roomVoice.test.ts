import { afterEach, describe, expect, it, vi } from "vitest";

import { RoomVoice } from "./roomVoice";
import { DEFAULT_PTT_KEY, pttKeyInUse, releasePttOnLeave, setPttKeyInUse } from "./voice";

/** A mic the test answers by hand, with tracks that say whether they were let go. */
function fakeMic() {
  const track = { stop: vi.fn() };
  let answer!: (m: unknown) => void;
  const getUserMedia = vi.fn(() => new Promise((resolve) => (answer = resolve)));
  return { track, getUserMedia, grant: () => answer({ getTracks: () => [track] }) };
}

class FakeEncoder {
  state = "configured";
  configure() {}
  close() {
    this.state = "closed";
  }
}
class FakeContext {
  destination = {};
  createMediaStreamSource() {
    return { connect() {} };
  }
  createScriptProcessor() {
    return { connect() {}, disconnect() {}, onaudioprocess: null };
  }
  createGain() {
    return { connect() {}, gain: { value: 1 } };
  }
  async resume() {}
  async close() {}
}

function stubPage(getUserMedia: unknown) {
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("AudioEncoder", FakeEncoder);
  vi.stubGlobal("AudioData", class {});
  vi.stubGlobal("AudioContext", FakeContext);
}

describe("room voice mic", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("goes live once the mic is allowed", async () => {
    const mic = fakeMic();
    stubPage(mic.getUserMedia);
    const wire = { sendBinary: vi.fn(() => true), mic: vi.fn(() => true) };
    const voice = new RoomVoice(wire);
    const starting = voice.start();
    mic.grant();
    await starting;
    expect(voice.getState()).toBe("live");
    expect(wire.mic).toHaveBeenCalledWith("on");
    voice.close();
    expect(mic.track.stop).toHaveBeenCalled();
  });

  it("does not go live when the panel closed while the permission prompt was up", async () => {
    const mic = fakeMic();
    stubPage(mic.getUserMedia);
    const wire = { sendBinary: vi.fn(() => true), mic: vi.fn(() => true) };
    const voice = new RoomVoice(wire);
    const starting = voice.start();
    expect(voice.getState()).toBe("starting");
    voice.close();
    mic.grant();
    await starting;
    expect(voice.getState()).toBe("off");
    expect(voice.talk.mic).toBe(false);
    expect(wire.mic).not.toHaveBeenCalledWith("on");
    // The mic the browser handed over late is let go.
    expect(mic.track.stop).toHaveBeenCalled();
  });
});

describe("push-to-talk key", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setPttKeyInUse(null);
  });

  it("is the voice's only while it says so", () => {
    expect(pttKeyInUse()).toBeNull();
    setPttKeyInUse(DEFAULT_PTT_KEY);
    expect(pttKeyInUse()).toBe("Backquote");
    setPttKeyInUse(null);
    expect(pttKeyInUse()).toBeNull();
  });

  it("is let go when the window loses focus or the page is hidden", () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    const release = vi.fn();
    const undo = releasePttOnLeave(release);
    win.dispatchEvent(new Event("blur"));
    expect(release).toHaveBeenCalledTimes(1);
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(release).toHaveBeenCalledTimes(1); // still visible
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(release).toHaveBeenCalledTimes(2);
    undo();
    win.dispatchEvent(new Event("blur"));
    expect(release).toHaveBeenCalledTimes(2);
  });
});
