import { describe, expect, it } from "vitest";

import type { RoomVoice } from "./roomVoice";
import { VoiceKeys, typingIn } from "./voiceControls";

function fakeVoice(ptt: boolean) {
  const log: string[] = [];
  const v = {
    state: "off",
    ptt,
    getState() {
      return this.state;
    },
    stop() {
      this.state = "off";
      log.push("stop");
    },
    hold(on: boolean) {
      log.push(on ? "hold" : "release");
    },
  };
  const start = async () => {
    v.state = "live";
    log.push("start");
  };
  return { v, keys: new VoiceKeys(v as unknown as RoomVoice, { current: start }), log };
}

describe("VoiceKeys", () => {
  it("Mic on/off: a tap of ` turns the mic on, the next one off; holding repeats nothing", async () => {
    const { keys, log } = fakeVoice(false);
    keys.key(true, false);
    await Promise.resolve();
    keys.key(true, true);
    keys.key(false, false);
    expect(log).toEqual(["start"]);
    keys.key(true, false);
    expect(log).toEqual(["start", "stop"]);
  });

  it("Push to talk: held ` turns the mic on and talks; let go stops talking, the mic stays ready", async () => {
    const { keys, log } = fakeVoice(true);
    await keys.talkDown();
    keys.talkUp();
    expect(log).toEqual(["start", "hold", "release"]);
    await keys.talkDown();
    expect(log.slice(-1)).toEqual(["hold"]);
  });

  it("TOUCHPAD + R1 with the mic off in Mic on/off: on only while held", async () => {
    const { keys, log } = fakeVoice(false);
    await keys.talkDown();
    keys.talkUp();
    expect(log).toEqual(["start", "hold", "release", "stop"]);
  });

  it("let go before the mic was ready: no talking left on", async () => {
    const { keys, log } = fakeVoice(true);
    const p = keys.talkDown();
    keys.talkUp();
    await p;
    expect(log).not.toContain("hold");
  });

  it("keys typed into a field are never talk keys", () => {
    expect(typingIn({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(typingIn({ tagName: "DIV", isContentEditable: false } as unknown as EventTarget)).toBe(false);
    expect(typingIn(null)).toBe(false);
  });
});
