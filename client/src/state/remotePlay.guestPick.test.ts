import { afterEach, describe, expect, it, vi } from "vitest";
import * as storage from "../lib/safeStorage";
import type { StreamError, StreamOptions } from "../lib/remotePlayStream";

// A Play Together friend put this stream's PS5 user on their controller, so the PS5 ended the
// stream ("Server shutting down"): it is never started again by itself (the engine's stream_end
// drives the Play screen's "Restart with the same settings").

const made: StreamOptions[] = [];
vi.mock("../lib/remotePlayStream", async (orig) => {
  const real = await orig<typeof import("../lib/remotePlayStream")>();
  class FakeStream {
    currentPhase = "connecting";
    constructor(readonly o: StreamOptions) {
      made.push(o);
    }
    setVolume() {}
    setAudioBuffer() {}
    setFit() {}
    setReplay() {}
    setPicture() {}
    setPictureHere() {}
    async start() {}
    stop() {}
  }
  return { ...real, RemotePlayStream: FakeStream };
});
const startAgain = vi.fn(async () => {});
vi.mock("./rpQuality", () => ({ useRpQualityStore: { getState: () => ({ startAgain }) } }));
const notes: string[] = [];
vi.mock("./notifications", () => ({ pushNotification: (_k: string, m: string) => notes.push(m) }));

afterEach(() => {
  vi.restoreAllMocks();
  made.length = 0;
  notes.length = 0;
  startAgain.mockClear();
});

describe("a stream a friend's controller took", () => {
  const begin = async (host: string) => {
    const { useRemotePlayStore } = await import("./remotePlay");
    vi.spyOn(storage, "safeSetItem").mockImplementation(() => true);
    useRemotePlayStore.setState({ stream: null, error: null, prefs: { ...useRemotePlayStore.getState().prefs, bitrateKbps: 0, dualSense: false } });
    const target = { host, name: "PS5", registKey: "", rpKey: "" };
    await useRemotePlayStore.getState().start(target);
    const o = made[made.length - 1];
    o.onPhase("playing");
    return { store: useRemotePlayStore, o, target };
  };
  const took = (o: StreamOptions) =>
    o.onError({ code: "console_ended", detail: "Server shutting down", guestPicked: 2 } as StreamError);

  it("never starts again by itself: the error stays for the Play screen's restart card", async () => {
    const { store, o } = await begin("192.168.1.70");
    took(o);
    expect(store.getState().error?.guestPicked).toBe(2);
    await new Promise((r) => setTimeout(r, 10));
    expect(startAgain).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it("keeps what the last start asked for after the stream ends", async () => {
    const { useRemotePlayStore } = await import("./remotePlay");
    vi.spyOn(storage, "safeSetItem").mockImplementation(() => true);
    useRemotePlayStore.setState({ stream: null, error: null, prefs: { ...useRemotePlayStore.getState().prefs, dualSense: false } });
    await useRemotePlayStore.getState().start({ host: "192.168.1.72", name: "PS5", registKey: "", rpKey: "" }, { quality: { codec: "h264" } });
    made[made.length - 1].onPhase("ended");
    expect(useRemotePlayStore.getState().sessionQuality).toBeNull();
    expect(useRemotePlayStore.getState().lastQuality).toEqual({ codec: "h264" });
  });

  it("does nothing new for a takeover nobody in Play Together caused", async () => {
    const { store, o } = await begin("192.168.1.71");
    o.onError({ code: "console_ended", detail: "Server shutting down" } as StreamError);
    expect(store.getState().error?.code).toBe("console_ended");
    await new Promise((r) => setTimeout(r, 10));
    expect(startAgain).not.toHaveBeenCalled();
  });
});
