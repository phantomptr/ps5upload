import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemotePlayStream, type StreamOptions } from "./remotePlayStream";
import { OPUS_SINE_PACKETS } from "./testdata/opusSine";

// What a stream lets go of when it ends: a page that played many sessions in one run kept each
// one's WebGL context, worklet and stream alive (an AudioWorkletNode outlives its closed context
// while its port listens, and its port held the stream).

class FakePort {
  onmessage: ((e: MessageEvent) => void) | null = null;
  sent: unknown[] = [];
  closed = false;
  postMessage(m: unknown) {
    this.sent.push(m);
  }
  close() {
    this.closed = true;
  }
}

let ctxs: FakeAudioContext[] = [];
let nodes: FakeWorkletNode[] = [];
let workers: FakeWorker[] = [];
/** Every animation frame asked for, so none outlives its test. */
const frames = new Set<ReturnType<typeof setTimeout>>();
let sockets: FakeSocket[] = [];

class FakeAudioContext {
  state = "running";
  sampleRate = 48000;
  currentTime = 0;
  destination = {};
  closed = 0;
  modules: string[] = [];
  audioWorklet = {
    addModule: async (url: string) => {
      this.modules.push(url);
    },
  };
  constructor() {
    ctxs.push(this);
  }
  resumes = 0;
  /** As a browser that holds sound back until a click: resume() only works when allowed. */
  allowResume = true;
  private listeners: Array<() => void> = [];
  addEventListener(_t: string, f: () => void) {
    this.listeners.push(f);
  }
  setState(st: string) {
    this.state = st;
    for (const f of this.listeners) f();
  }
  resume() {
    this.resumes++;
    if (this.allowResume && this.state !== "closed") this.setState("running");
    return Promise.resolve();
  }
  createGain() {
    return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  }
  close() {
    this.closed++;
    this.state = "closed";
    return Promise.resolve();
  }
}

class FakeWorkletNode {
  port = new FakePort();
  connect = vi.fn();
  disconnect = vi.fn();
  constructor() {
    nodes.push(this);
  }
}

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  sent: unknown[] = [];
  terminated = false;
  constructor(readonly url: URL | string) {
    workers.push(this);
  }
  postMessage(m: unknown) {
    this.sent.push(m);
    if (m && typeof m === "object" && "probe" in m) setTimeout(() => this.onmessage?.({ data: { ready: true } } as MessageEvent), 0);
  }
  terminate() {
    this.terminated = true;
  }
}

/** Closes of fake sockets not told of yet. */
const closing = new Set<() => void>();

class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  sent: unknown[] = [];
  send(m: unknown) {
    this.sent.push(m);
  }
  close() {
    this.readyState = 3;
    const tell = () => {
      if (closing.delete(tell)) this.onclose?.();
    };
    closing.add(tell);
    setTimeout(tell, 0);
  }
}

/** Just what a stream touches of the page (vitest runs in node here). */
function fakeCanvas() {
  return {
    dataset: {} as Record<string, string>,
    className: "",
    width: 0,
    height: 0,
    style: { setProperty() {}, imageRendering: "", cssText: "" },
    addEventListener() {},
    getContext: () => null,
    ownerDocument: { defaultView: null },
  };
}

beforeEach(() => {
  // Events too: held-back sound waits for a click or key on the window.
  const events = new EventTarget();
  vi.stubGlobal("window", {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb: () => void) => {
      const id = setTimeout(cb, 16);
      frames.add(id);
      return id as unknown as number;
    },
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });
  const docEvents = new EventTarget();
  vi.stubGlobal("document", {
    createElement: () => fakeCanvas(),
    addEventListener: docEvents.addEventListener.bind(docEvents),
    removeEventListener: docEvents.removeEventListener.bind(docEvents),
    dispatchEvent: docEvents.dispatchEvent.bind(docEvents),
    visibilityState: "visible",
  });
  ctxs = [];
  nodes = [];
  workers = [];
  sockets = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("VideoDecoder", { isConfigSupported: async () => ({ supported: true }) });
});
afterEach(async () => {
  vi.useRealTimers();
  await new Promise((r) => setTimeout(r, 0));
  // A fake socket tells of its close a tick later: now at the latest, while the page's stand-ins are
  // there (a tick is not enough on a busy computer). One told may close another: until none is left.
  while (closing.size) for (const tell of [...closing]) tell();
  // One closed later still, by a timer of the stream's own, has nobody to tell any more.
  for (const socket of sockets) socket.onclose = null;
  // A stream a test left running must not tick once `window` is gone.
  for (const id of frames) clearTimeout(id);
  frames.clear();
  vi.unstubAllGlobals();
});

function options(): StreamOptions & { phases: string[] } {
  const phases: string[] = [];
  return {
    phases,
    host: "192.168.1.100",
    registKey: "00",
    rpKey: "00",
    width: 1920,
    height: 1080,
    codec: "h264",
    onPhase: (p) => phases.push(p),
    onStats: () => {},
    onError: () => {},
    readPad: () => ({ buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 }),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 5));

describe("RemotePlayStream at its end", () => {
  it("gives back the WebGL context and lets go of the worklet, worker and AudioContext", async () => {
    const o = options();
    const s = new RemotePlayStream(o);
    await s.start();
    // The decoding worker gets ready in the background (the session does not wait for it).
    await flush();
    expect(ctxs).toHaveLength(1);
    // The worklet once per context, from the app's own file (not a blob: URL).
    expect(ctxs[0].modules).toHaveLength(1);
    expect(ctxs[0].modules[0]).not.toMatch(/^blob:/);
    expect(nodes).toHaveLength(1);
    // Decoding in the worker, which feeds the worklet over a port of its own.
    expect(workers).toHaveLength(1);
    expect(workers[0].sent.some((m) => m && typeof m === "object" && "port" in m)).toBe(true);
    expect(nodes[0].port.sent.some((m) => m && typeof m === "object" && "feed" in m)).toBe(true);

    // As if a frame had been drawn with WebGL.
    const pass = { release: vi.fn(), dispose: vi.fn(), lost: false };
    (s as unknown as { drawer: unknown }).drawer = { kind: "gl", pass };

    s.stop();
    await flush();
    expect(o.phases[o.phases.length - 1]).toBe("ended");
    expect(pass.release).toHaveBeenCalledTimes(1);
    expect((s as unknown as { drawer: unknown }).drawer).toBeNull();
    expect(ctxs[0].closed).toBe(1);
    expect(nodes[0].port.onmessage).toBeNull();
    expect(nodes[0].port.closed).toBe(true);
    expect(nodes[0].disconnect).toHaveBeenCalled();
    expect(workers[0].terminated).toBe(true);
    expect(workers[0].onmessage).toBeNull();
  });

  it("keeps decoding on the page where a worker cannot decode Opus", async () => {
    vi.stubGlobal(
      "Worker",
      class extends FakeWorker {
        postMessage(m: unknown) {
          this.sent.push(m);
          setTimeout(() => this.onmessage?.({ data: { ready: false } } as MessageEvent), 0);
        }
      },
    );
    const s = new RemotePlayStream(options());
    await s.start();
    await flush();
    expect(workers[0].terminated).toBe(true);
    expect(nodes[0].port.sent.some((m) => m && typeof m === "object" && "feed" in m)).toBe(false);
    expect((s as unknown as { audioWorker: unknown }).audioWorker).toBeNull();
    s.stop();
    await flush();
  });

  it("schedules the sound itself where no worklet loads, and still closes the context", async () => {
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        audioWorklet = { addModule: async () => Promise.reject(new Error("refused")) };
      },
    );
    const s = new RemotePlayStream(options());
    await s.start();
    expect(nodes).toHaveLength(0);
    expect(workers).toHaveLength(0);
    s.stop();
    await flush();
    expect(ctxs[0].closed).toBe(1);
  });

  it("starts held-back sound on the next click and stops listening at the end", async () => {
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        state = "suspended";
        allowResume = false;
      },
    );
    const s = new RemotePlayStream(options());
    await s.start();
    await flush();
    const ctx = ctxs[0];
    expect(s.soundBlocked()).toBe(true);
    // A click anywhere in the app: the browser now allows it.
    ctx.allowResume = true;
    window.dispatchEvent(new Event("pointerdown"));
    expect(ctx.state).toBe("running");
    expect(s.soundBlocked()).toBe(false);
    // Stopped later (another app took the sound device): a key starts it again.
    ctx.setState("suspended");
    expect(s.soundBlocked()).toBe(true);
    window.dispatchEvent(new Event("keydown"));
    expect(s.soundBlocked()).toBe(false);
    // Ended: a click does nothing to the closed context.
    s.stop();
    await flush();
    const before = ctx.resumes;
    window.dispatchEvent(new Event("pointerdown"));
    expect(ctx.resumes).toBe(before);
  });

  it("does not start behind a stop that came while it checked the codecs", async () => {
    const o = options();
    const s = new RemotePlayStream(o);
    const starting = s.start();
    s.stop();
    await starting;
    await flush();
    // The one socket is the stop's own word to the engine; the start never connected.
    expect(sockets).toHaveLength(1);
    expect(o.phases).not.toContain("connecting");
    expect(o.phases).toEqual(["ended"]);
  });

  const opened = async (o = options()) => {
    const errors: Array<{ code: string; detail: string }> = [];
    o.onError = (e) => errors.push(e);
    const s = new RemotePlayStream(o);
    await s.start();
    const ws = sockets[sockets.length - 1];
    ws.onopen?.();
    return { s, ws, errors, o };
  };

  it("says why the console ended the stream, and that nothing is running any more", async () => {
    const a = await opened();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Server shutting down" }) });
    expect(a.errors).toEqual([{ code: "console_ended", detail: "Server shutting down" }]);
    a.s.stop();
    await flush();

    const b = await opened();
    b.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "no session" }) });
    expect(b.errors[0].code).toBe("no_session");
    b.s.stop();
    await flush();
  });

  it("says the stream's own PS5 user is in use on the console, when the engine says (#1041)", async () => {
    const a = await opened();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Server shutting down", same_user: "picked" }) });
    expect(a.errors).toEqual([{ code: "console_ended", detail: "Server shutting down", sameUser: "picked" }]);
    a.s.stop();
    await flush();
    // In front since the start, as the stats said: told apart, a PS5 with one user always is.
    const f = await opened();
    f.ws.onmessage?.({ data: JSON.stringify({ stage: "stats", same_user_in_front: true }) });
    f.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Server shutting down", same_user: "in_front" }) });
    expect(f.errors).toEqual([{ code: "console_ended", detail: "Server shutting down", sameUser: "in_front", frontFromStart: true }]);
    f.s.stop();
    await flush();
    // A word the page doesn't know (a newer engine): nothing claimed.
    const b = await opened();
    b.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Server shutting down", same_user: "maybe" }) });
    expect(b.errors).toEqual([{ code: "console_ended", detail: "Server shutting down" }]);
    b.s.stop();
    await flush();
    // A Play Together player explains it: that wins.
    const c = await opened();
    c.ws.onmessage?.({
      data: JSON.stringify({ stage: "ended", reason: "Server shutting down", guest_picked: 2, same_user: "in_front" }),
    });
    expect(c.errors).toEqual([{ code: "console_ended", detail: "Server shutting down", guestPicked: 2 }]);
    c.s.stop();
    await flush();
  });

  it("sends the paired user's account with the start only when it is known (#1041)", async () => {
    const a = await opened({ ...options(), accountId: "AAAAAAAAAAE=" });
    expect(JSON.parse(a.ws.sent[0] as string).account_id).toBe("AAAAAAAAAAE=");
    a.s.stop();
    await flush();
    const b = await opened();
    expect("account_id" in JSON.parse(b.ws.sent[0] as string)).toBe(false);
    b.s.stop();
    await flush();
  });

  it("names the Play Together player who took the stream's user, when the engine says", async () => {
    const a = await opened();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Server shutting down", guest_picked: 2 }) });
    expect(a.errors).toEqual([{ code: "console_ended", detail: "Server shutting down", guestPicked: 2 }]);
    a.s.stop();
    await flush();
    // Not a player a guest can be: ignored.
    const b = await opened();
    b.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Server shutting down", guest_picked: 1 }) });
    expect(b.errors).toEqual([{ code: "console_ended", detail: "Server shutting down" }]);
    b.s.stop();
    await flush();
  });

  it("says nothing about a stream the player stopped", async () => {
    const a = await opened();
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    expect(a.errors).toEqual([]);
    await flush();
  });

  // Stop while connecting at a high bitrate, and the engine's start failing in that moment: the
  // error went to the store, which took it for the PS5 refusing the bitrate, set Bitrate back to
  // Auto and started the stream again after the Stop.
  it("says nothing about a start that failed after the player stopped it", async () => {
    const a = await opened();
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "error", code: "other", error: "handshake failed" }) });
    expect(a.errors).toEqual([]);
    await flush();
  });

  // The console's controller effects, for a bug report (#1009, #1013).
  it("records the controller effects that came, were passed on, and reached the pad", async () => {
    const { rpClientSessions } = await import("./rpClientSessions");
    const sink = { triggers: vi.fn(), intensity: vi.fn(), haptics: vi.fn(), rumble: vi.fn(async () => true) };
    const a = await opened({
      ...options(),
      dualSense: sink,
      gamepads: () => [],
      padStats: async () => ({ pad_opens: 6, pad_lost: 5, triggers_written: 3, rumble_written: 1 }),
    });
    const effect = [0x21, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    a.ws.onmessage?.({ data: JSON.stringify({ triggers: { left: effect, right: effect } }) });
    a.ws.onmessage?.({ data: JSON.stringify({ triggers: { left: effect, right: effect } }) });
    a.ws.onmessage?.({ data: JSON.stringify({ ds_intensity: [1, 2] }) });
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [10, 20] }) });
    expect(sink.triggers).toHaveBeenCalledTimes(2);
    expect(sink.intensity).toHaveBeenCalledWith(1, 2);
    // #1009: in DualSense mode the rumble goes to the app's HID writer, not the browser.
    expect(sink.rumble).toHaveBeenCalledWith(10, 20);
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    expect(a.o.phases[a.o.phases.length - 1]).toBe("ended");
    // The end stops the motors.
    expect(sink.rumble).toHaveBeenLastCalledWith(0, 0);
    const all = rpClientSessions();
    expect(all[all.length - 1].pad_feedback).toEqual({
      dualsense: true,
      rumble_received: 1,
      rumble_played: 1,
      rumble_hid: 1,
      rumble_browser: 0,
      rumble_none: 0,
      rumble_pads: 0,
      rumble_actuators: 0,
      triggers_received: 2,
      intensity_received: 1,
      haptics_received: 0,
      light_received: 0,
      light_sent: 0,
      native: { pad_opens: 6, pad_lost: 5, triggers_written: 3, rumble_written: 1 },
    });
  });

  it("#1009: rumble the app could not write goes to the browser's vibration, and is counted only where it went", async () => {
    const { rpClientSessions } = await import("./rpClientSessions");
    const played: unknown[] = [];
    const pad = { id: "Wireless Controller", vibrationActuator: { playEffect: (...x: unknown[]) => played.push(x), reset: vi.fn() } } as unknown as Gamepad;
    let pads: (Gamepad | null)[] = [pad];
    const sink = { triggers: vi.fn(), intensity: vi.fn(), haptics: vi.fn(), rumble: vi.fn(async () => false) };
    const a = await opened({ ...options(), dualSense: sink, gamepads: () => pads, padStats: async () => ({}) });
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [200, 0] }) });
    await flush();
    expect(played).toHaveLength(1);
    // No pad that can vibrate: nowhere, and not counted as played.
    pads = [{ id: "Other", vibrationActuator: null } as unknown as Gamepad];
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [100, 0] }) });
    await flush();
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    const all = rpClientSessions();
    const fed = all[all.length - 1]?.pad_feedback;
    expect(fed).toMatchObject({ rumble_received: 2, rumble_played: 1, rumble_hid: 0, rumble_browser: 1, rumble_none: 1, rumble_pads: 1, rumble_actuators: 1 });
  });

  it("#1009: the motors stop when the window is left and when the picture here is turned off", async () => {
    const sink = { triggers: vi.fn(), intensity: vi.fn(), haptics: vi.fn(), rumble: vi.fn(async () => true) };
    const a = await opened({ ...options(), dualSense: sink, gamepads: () => [] });
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [255, 255] }) });
    window.dispatchEvent(new Event("blur"));
    expect(sink.rumble).toHaveBeenLastCalledWith(0, 0);
    // Nothing runs: leaving again sends nothing more.
    const n = sink.rumble.mock.calls.length;
    window.dispatchEvent(new Event("blur"));
    expect(sink.rumble.mock.calls.length).toBe(n);
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [50, 60] }) });
    a.s.setPictureHere(false);
    expect(sink.rumble).toHaveBeenLastCalledWith(0, 0);
    // Paused here: the console's rumble is not played.
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [70, 80] }) });
    expect(sink.rumble).not.toHaveBeenCalledWith(70, 80);
    a.s.stop();
    await flush();
  });

  // #1009 (Windows): the session began with no DualSense (so no DualSense mode), the pad showed
  // up a minute later, the web view gave it no vibration, and 8405 rumble levels went nowhere.
  it("#1009: without DualSense mode, rumble reaches a DualSense the app opened after the start", async () => {
    const { rpClientSessions } = await import("./rpClientSessions");
    const mute = { id: "DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c)", vibrationActuator: null } as unknown as Gamepad;
    let pads: (Gamepad | null)[] = [];
    // The app's writer: no DualSense open yet, then one opened.
    let open = false;
    const padRumble = { rumble: vi.fn(async () => open) };
    const a = await opened({ ...options(), padRumble, gamepads: () => pads, padStats: async () => ({}) });
    // Not DualSense mode: the console is not told the pad is one.
    expect("dualsense" in JSON.parse(a.ws.sent[0] as string)).toBe(false);
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [200, 0] }) });
    await flush();
    // The pad shows up: the browser sees it with no motors, the app opens it.
    pads = [mute];
    open = true;
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [150, 30] }) });
    await flush();
    expect(padRumble.rumble).toHaveBeenCalledWith(150, 30);
    // The pad goes away again: back to "nowhere", not latched either way.
    open = false;
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [100, 0] }) });
    await flush();
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    const all = rpClientSessions();
    expect(all[all.length - 1]?.pad_feedback).toMatchObject({
      dualsense: false,
      rumble_received: 3,
      rumble_played: 1,
      rumble_hid: 1,
      rumble_browser: 0,
      rumble_none: 2,
    });
  });

  it("records a session without DualSense mode, and rumble held back by vibration being off", async () => {
    const { rpClientSessions } = await import("./rpClientSessions");
    const a = await opened({ ...options(), gamepads: () => [], rumble: () => false });
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [10, 20] }) });
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    const all = rpClientSessions();
    expect(all[all.length - 1].pad_feedback).toEqual({
      dualsense: false,
      rumble_received: 1,
      rumble_played: 0,
      rumble_hid: 0,
      rumble_browser: 0,
      rumble_none: 0,
      triggers_received: 0,
      intensity_received: 0,
      haptics_received: 0,
      light_received: 0,
      light_sent: 0,
    });
  });

  // #1013: the console sent ~68k light-bar colours in one session and the pad never lit up.
  it("#1013: the console's light-bar colour goes to the app's writer, changes only, and is recorded", async () => {
    const { rpClientSessions } = await import("./rpClientSessions");
    // The app's writer, which takes only a change (lib/dualSense.ts PadLight, tested there).
    let last = "";
    const handed: number[][] = [];
    const padLight = {
      light: vi.fn((c: readonly number[]) => {
        if (c.join() === last) return false;
        last = c.join();
        handed.push([...c]);
        return true;
      }),
    };
    const shown: number[][] = [];
    const a = await opened({ ...options(), padLight, gamepads: () => [], onLight: (c) => shown.push(c) });
    for (let i = 0; i < 50; i++) a.ws.onmessage?.({ data: JSON.stringify({ light: [0, 0, 64] }) });
    a.ws.onmessage?.({ data: JSON.stringify({ light: [255, 16, 0] }) });
    // Paused here: the controller is not played here, so the pad is not lit either.
    a.s.setPictureHere(false);
    a.ws.onmessage?.({ data: JSON.stringify({ light: [1, 2, 3] }) });
    expect(padLight.light).toHaveBeenCalledTimes(51);
    expect(handed).toEqual([
      [0, 0, 64],
      [255, 16, 0],
    ]);
    // The screen still shows each one.
    expect(shown.length).toBe(52);
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    const all = rpClientSessions();
    expect(all[all.length - 1]?.pad_feedback).toMatchObject({ light_received: 52, light_sent: 2, light_last: "#010203" });
  });

  // #1435: nobody has the device, so the report has to say what the PS5 sent and what became of it.
  it("#1435: a report made while the session runs has its controller effects so far", async () => {
    const { rpClientSessions } = await import("./rpClientSessions");
    const a = await opened({ ...options(), gamepads: () => [] });
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [200, 0] }) });
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [0, 0] }) });
    a.ws.onmessage?.({ data: JSON.stringify({ light: [0, 0, 64] }) });
    await flush();
    const running = rpClientSessions();
    const now = running[running.length - 1];
    expect(now.ended_at).toBeNull();
    // No controller here can vibrate and nothing can set a light: it all came and went nowhere.
    expect(now.pad_feedback).toMatchObject({ dualsense: false, rumble_received: 2, rumble_none: 2, rumble_played: 0, light_received: 1, light_sent: 0 });
    // Read again later: the counts have moved on, and what was handed out before is a copy.
    a.ws.onmessage?.({ data: JSON.stringify({ rumble: [10, 10] }) });
    await flush();
    expect(rpClientSessions().slice(-1)[0].pad_feedback?.rumble_received).toBe(3);
    expect(now.pad_feedback?.rumble_received).toBe(2);
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    const ended = rpClientSessions().slice(-1)[0];
    expect(ended.ended_at).not.toBeNull();
    expect(ended.pad_feedback).toMatchObject({ rumble_received: 3, rumble_none: 3 });
  });

  it("#1435: haptics a DualSense cannot play are counted as rumble by where they went, apart from the console's rumble", async () => {
    const { rpClientSessions } = await import("./rpClientSessions");
    // The app's writer takes the first level and no later one (the pad went away).
    let open = true;
    const sink = { triggers: vi.fn(), intensity: vi.fn(), haptics: vi.fn(), rumble: vi.fn(async () => open) };
    const a = await opened({ ...options(), dualSense: sink, gamepads: () => [], padStats: async () => ({}) });
    // What lib/dualSense.ts does with haptics frames it cannot play: a rumble level.
    a.s.vibrate(120, 120);
    await flush();
    open = false;
    a.s.vibrate(90, 90);
    await flush();
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    const fed = rpClientSessions().slice(-1)[0].pad_feedback;
    expect(fed).toMatchObject({ haptics_rumble_hid: 1, haptics_rumble_none: 1, rumble_received: 0, rumble_hid: 0, rumble_none: 0, rumble_played: 0 });
    expect(fed?.haptics_rumble_browser).toBeUndefined();
  });

  it("#1435: the log says once, at the end, what the PS5 sent for the controller and where it went", async () => {
    const { useLogsStore } = await import("../state/logs");
    const lines = () =>
      useLogsStore
        .getState()
        .entries.filter((e) => e.source === "remote-play" && e.message.startsWith("controller effects from the PS5: "))
        .map((e) => e.message);
    const before = lines().length;
    const a = await opened({ ...options(), gamepads: () => [] });
    for (let i = 0; i < 40; i++) a.ws.onmessage?.({ data: JSON.stringify({ rumble: [i, 0] }) });
    const effect = [0x21, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    a.ws.onmessage?.({ data: JSON.stringify({ triggers: { left: effect, right: effect } }) });
    a.ws.onmessage?.({ data: JSON.stringify({ light: [9, 9, 9] }) });
    await flush();
    // Counting only while it plays: nothing is logged per message.
    expect(lines().length).toBe(before);
    a.s.stop();
    a.ws.onmessage?.({ data: JSON.stringify({ stage: "ended", reason: "Client stopped" }) });
    await flush();
    const said = lines().slice(before);
    expect(said).toEqual([
      "controller effects from the PS5: DualSense mode off; rumble 40 (to a DualSense 0, through the Gamepad API 0, nowhere 40, not passed on 0); trigger effects 1 (to a DualSense 0, nowhere 1); haptics 0 (to a DualSense 0, nowhere 0); light bar 1 (to a DualSense 0, nowhere 1)",
    ]);
  });

  it("asks the engine for the chosen bitrate, and for nothing on Auto", async () => {
    const startOf = async (bitrateKbps?: number) => {
      const s = new RemotePlayStream({ ...options(), bitrateKbps });
      await s.start();
      const ws = sockets[sockets.length - 1] as unknown as { send: (m: string) => void; onopen?: () => void };
      const sent: string[] = [];
      ws.send = (m) => sent.push(m);
      ws.onopen?.();
      s.stop();
      await flush();
      return JSON.parse(sent[0]) as Record<string, unknown>;
    };
    expect((await startOf(30000)).bitrate_kbps).toBe(30000);
    expect(await startOf(undefined)).not.toHaveProperty("bitrate_kbps");
  });

  it("sends what is held again on a new socket: the engine let go when the old one left", async () => {
    const sent: string[] = [];
    const o = options();
    o.readPad = () => ({ buttons: 1, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 });
    const s = new RemotePlayStream(o);
    await s.start();
    const first = sockets[0] as unknown as { readyState: number; send: (m: string) => void; onopen?: () => void };
    first.readyState = 1;
    first.send = (m) => sent.push(m);
    vi.stubGlobal("WebSocket", Object.assign(FakeSocket, { OPEN: 1 }));
    s.sendPad();
    s.sendPad();
    expect(sent.filter((m) => m.includes('"pad"'))).toHaveLength(1);
    (s as unknown as { connect: (a: boolean) => void }).connect(true);
    const second = sockets[1] as unknown as { readyState: number; send: (m: string) => void };
    second.readyState = 1;
    second.send = (m) => sent.push(m);
    s.sendPad();
    expect(sent.filter((m) => m.includes('"pad"'))).toHaveLength(2);
    s.stop();
    await flush();
  });

  it("a PS tap let go before it went out is still sent, then let go a moment later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const sent: string[] = [];
      const o = options();
      let buttons = 32768;
      o.readPad = () => ({ buttons, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 });
      const s = new RemotePlayStream(o);
      await s.start();
      const ws = sockets[0] as unknown as { readyState: number; send: (m: string) => void };
      ws.readyState = 1;
      ws.send = (m) => sent.push(m);
      vi.stubGlobal("WebSocket", Object.assign(FakeSocket, { OPEN: 1 }));
      const pads = () => sent.filter((m) => m.includes('"pad"')).map((m) => (JSON.parse(m) as { pad: { buttons: number } }).pad.buttons);
      s.sendPad();
      expect(pads()).toEqual([32768]);
      // Up again 2 ms later: PS stays down a moment, nothing new goes out.
      vi.advanceTimersByTime(2);
      buttons = 0;
      s.sendPad();
      expect(pads()).toEqual([32768]);
      // The latch lets go by itself (no frame needed).
      vi.advanceTimersByTime(200);
      expect(pads()).toEqual([32768, 0]);
      vi.useRealTimers();
      s.stop();
      await flush();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go when the page goes to the background, where no frame will read the pad", async () => {
    const o = options();
    let hidden = 0;
    o.onHidden = () => hidden++;
    const s = new RemotePlayStream(o);
    await s.start();
    const send = vi.spyOn(s, "sendPad");
    (document as unknown as { visibilityState: string }).visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hidden).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    s.stop();
    await flush();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hidden).toBe(1);
  });

  it("ends a session no decoder will ever take, rather than stream to nothing", async () => {
    const a = await opened();
    (a.s as unknown as { cannotDecode: (d: string) => void }).cannotDecode("no");
    expect(a.errors[0].code).toBe("decode");
    expect((a.s as unknown as { stopping: boolean }).stopping).toBe(true);
    await flush();
  });
});

describe("the picture on this device", () => {
  /** A socket that keeps what the page sends, opened. */
  class SentSocket extends FakeSocket {
    sent: string[] = [];
    send(m?: unknown) {
      this.sent.push(String(m));
    }
  }
  const started = async (o: StreamOptions) => {
    vi.stubGlobal("WebSocket", SentSocket);
    const s = new RemotePlayStream(o);
    await s.start();
    await flush();
    const ws = sockets[0] as unknown as SentSocket;
    ws.readyState = 1;
    ws.onopen?.();
    return { s, ws };
  };
  const msgs = (ws: SentSocket) => ws.sent.map((m) => JSON.parse(m) as Record<string, unknown>);
  const internals = (s: RemotePlayStream) => s as unknown as { video: unknown; drawer: unknown; ticking: boolean; header: unknown };

  it("off, keeps nothing running and sends no controller; on, comes back and asks for a keyframe", async () => {
    let press = 0;
    const heard: boolean[] = [];
    const o: StreamOptions = {
      ...options(),
      readPad: () => ({ buttons: ++press, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 }),
      onPictureHere: (on) => heard.push(on),
    };
    const { s, ws } = await started(o);
    expect(ctxs).toHaveLength(1);
    const first = s.canvas;
    const pass = { release: vi.fn(), lost: false };
    const decoder = { close: vi.fn(), state: "configured" };
    const raw = internals(s);
    raw.drawer = { kind: "gl", pass };
    raw.video = decoder;
    s.sendPad();
    expect(msgs(ws).some((m) => "pad" in m)).toBe(true);

    ws.sent.length = 0;
    s.setPictureHere(false);
    expect(heard).toEqual([false]);
    expect(msgs(ws)).toEqual([{ picture: false }]);
    expect(decoder.close).toHaveBeenCalled();
    expect(raw.video).toBeNull();
    expect(pass.release).toHaveBeenCalled();
    expect(raw.drawer).toBeNull();
    expect(ctxs[0].closed).toBe(1);
    expect(workers[0].terminated).toBe(true);
    expect(raw.ticking).toBe(false);
    // A new canvas: the old one's context is gone with it. And its pixels.
    expect(s.canvas).not.toBe(first);
    expect(first.width).toBe(0);
    // No controller, no recording, and media still on its way is dropped.
    s.sendPad();
    expect(msgs(ws).some((m) => "pad" in m)).toBe(false);
    expect(s.captureMedia(60)).toBeNull();
    await expect(s.snapshot()).resolves.toBeNull();
    const record = new Uint8Array([1, 0, 0, 1, 0x65]).buffer;
    ws.onmessage?.({ data: record });
    expect(raw.video).toBeNull();
    // The decoder's watchdog has nothing to judge.
    (s as unknown as { watchDecoder(): void }).watchDecoder();
    expect(raw.video).toBeNull();

    // The session goes on: the reconnect keeps asking for it off.
    ws.sent.length = 0;
    ws.onopen?.();
    expect(msgs(ws)[0].picture).toBe(false);

    ws.sent.length = 0;
    s.setPictureHere(true);
    expect(heard).toEqual([false, true]);
    expect(msgs(ws)).toEqual([{ picture: true }, { keyframe: true }]);
    expect(ctxs).toHaveLength(2);
    expect(raw.ticking).toBe(true);
    s.stop();
    ws.close();
    await flush();
  });

  it("on again after the stream ended opens nothing", async () => {
    const heard: boolean[] = [];
    const { s, ws } = await started({ ...options(), onPictureHere: (on) => heard.push(on) });
    s.setPictureHere(false);
    expect(ctxs).toHaveLength(1);
    s.stop();
    ws.close();
    await flush();
    heard.length = 0;
    s.setPictureHere(true);
    expect(ctxs).toHaveLength(1);
    expect(internals(s).ticking).toBe(false);
    expect(s.pictureHere).toBe(false);
    expect(heard).toEqual([]);
  });

  it("starts off when asked, with no sound made, and says so in the start message", async () => {
    const { s, ws } = await started({ ...options(), pictureHere: false });
    expect(ctxs).toHaveLength(0);
    expect(s.pictureHere).toBe(false);
    expect(msgs(ws)[0]).toMatchObject({ host: "192.168.1.100", picture: false });
    s.stop();
    ws.close();
    await flush();
  });

  it("a page joining says nothing and follows what the engine tells it", async () => {
    const heard: boolean[] = [];
    const { s, ws } = await started({ ...options(), attach: true, onPictureHere: (on) => heard.push(on) });
    expect("picture" in msgs(ws)[0]).toBe(false);
    ws.onmessage?.({ data: JSON.stringify({ picture: false }) });
    expect(heard).toEqual([false]);
    expect(s.pictureHere).toBe(false);
    s.stop();
    ws.close();
    await flush();
  });
});

describe("RemotePlayStream with a decoder that never shows a picture (#683)", () => {
  /** Every decoder fails as soon as it is configured, and remembers how it was set up. */
  function failingDecoders() {
    const made: VideoDecoderConfig[] = [];
    class FailingDecoder {
      static isConfigSupported = async () => ({ supported: true });
      constructor(private readonly init: VideoDecoderInit) {}
      configure(c: VideoDecoderConfig) {
        made.push(c);
        queueMicrotask(() => this.init.error(new DOMException("Decoder failure", "EncodingError")));
      }
      decode() {}
      close() {}
      flush = async () => {};
    }
    vi.stubGlobal("VideoDecoder", FailingDecoder);
    return made;
  }
  // An H.264 header with a minimal SPS and PPS.
  const HEADER = Uint8Array.from([0, 0, 0, 1, 0x67, 0x4d, 0x40, 0x28, 0xe8, 0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80]);
  const settle = async () => {
    for (let i = 0; i < 40; i++) await flush();
  };
  const open = (s: RemotePlayStream, hevc: boolean) => {
    const p = s as unknown as { hevc: boolean; codecChoice: string; header: Uint8Array; openVideo(): void };
    p.hevc = hevc;
    p.codecChoice = hevc ? "h265" : "h264";
    p.header = HEADER;
    p.openVideo();
  };

  it("on H.264: hardware a few times, then as Annex B, software a few times, then one error and the end", async () => {
    const made = failingDecoders();
    const errors: string[] = [];
    const o = { ...options(), onError: (e: { code: string }) => errors.push(e.code) };
    const s = new RemotePlayStream(o);
    await s.start();
    open(s, false);
    await settle();
    expect(made.map((c) => [c.hardwareAcceleration, !!c.description])).toEqual([
      ["prefer-hardware", true],
      ["prefer-hardware", true],
      ["prefer-hardware", true],
      // Annex B: no description.
      ["prefer-hardware", false],
      ["prefer-hardware", false],
      ["prefer-hardware", false],
      // Software in AVC form again (WebKitGTK's software decoder takes only that).
      ["prefer-software", true],
      ["prefer-software", true],
      ["prefer-software", true],
    ]);
    expect(errors).toEqual(["decode"]);
    expect(o.phases[o.phases.length - 1]).toBe("ended");
  });

  /** An element for the media player (MsePlayer) and the canvas it covers, under a parent. */
  function mediaPage() {
    const el = (tag: string) => {
      // The canvas's fields, but a real addEventListener: the test fires "error" at the <video>.
      const { addEventListener: _, ...canvas } = fakeCanvas();
      return Object.assign(new EventTarget(), {
        ...canvas,
        tag,
        src: "",
        muted: false,
        paused: true,
        currentTime: 0,
        playbackRate: 1,
        classList: { add() {} },
        parentElement: { append() {} },
        play: () => Promise.resolve(),
        removeAttribute() {},
        querySelector: () => null,
        append() {},
        remove() {},
      });
    };
    (document as unknown as { createElement: unknown }).createElement = el;
    const sources: EventTarget[] = [];
    class FakeMs extends EventTarget {
      static isTypeSupported = (t: string) => t.startsWith("video/");
      readyState = "closed";
      constructor() {
        super();
        sources.push(this);
      }
      endOfStream() {}
    }
    vi.stubGlobal("MediaSource", FakeMs);
    Object.assign(window, { MediaSource: FakeMs });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fake");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    return { sources };
  }

  it("#720: the media player failing every open ends with one decode error, not a loop", async () => {
    failingDecoders();
    const { sources } = mediaPage();
    const errors: string[] = [];
    const o = { ...options(), onError: (e: { code: string }) => errors.push(e.code) };
    const s = new RemotePlayStream(o);
    await s.start();
    open(s, false);
    await settle();
    const mse = (s as unknown as { mse: unknown }).mse;
    // WebCodecs gave up and the media player took over; its <video> fails every open.
    expect(mse).not.toBeNull();
    const video = (mse as unknown as { video: { el: EventTarget } }).video.el;
    for (let i = 0; i < 1000; i++) video.dispatchEvent(new Event("error"));
    await settle();
    expect(sources.length).toBe(3);
    expect(errors).toEqual(["decode"]);
    expect(o.phases[o.phases.length - 1]).toBe("ended");
    vi.restoreAllMocks();
  });

  it("Settings › Video decoding › System media player: MSE from the start, no VideoDecoder made", async () => {
    const made = failingDecoders();
    const { sources } = mediaPage();
    const s = new RemotePlayStream({ ...options(), decoding: "mse" });
    await s.start();
    open(s, false);
    await settle();
    expect(made).toEqual([]);
    expect((s as unknown as { mse: unknown }).mse).not.toBeNull();
    expect(sources.length).toBe(1);
    s.stop();
    vi.restoreAllMocks();
  });

  it("#720: full screen moves the picture's host: the media player's picture goes along and plays on", async () => {
    failingDecoders();
    mediaPage();
    const s = new RemotePlayStream({ ...options(), decoding: "mse" });
    await s.start();
    open(s, false);
    await settle();
    const mse = (s as unknown as { mse: { element: object; video: { el: { paused: boolean; play(): Promise<void> } } } })
      .mse;
    const plays = vi.spyOn(mse.video.el, "play");
    const host = () => {
      const kids: object[] = [];
      const h = {
        kids,
        appendChild(c: { parentElement: unknown }) {
          kids.push(c);
          c.parentElement = h;
        },
        removeChild(c: { parentElement: unknown }) {
          kids.splice(kids.indexOf(c), 1);
          c.parentElement = null;
        },
      };
      return h;
    };
    const windowed = host();
    const unmount = s.mount(windowed as unknown as HTMLElement);
    expect(windowed.kids).toEqual([s.canvas, mse.element]);
    // Into full screen: the old host is let go and a new one takes both.
    unmount();
    expect(windowed.kids).toEqual([]);
    const full = host();
    s.mount(full as unknown as HTMLElement);
    expect(full.kids).toEqual([s.canvas, mse.element]);
    // A <video> taken out of the page pauses: it is played again.
    expect(plays).toHaveBeenCalled();
    s.stop();
    vi.restoreAllMocks();
  });

  it("no WebCodecs and the picture on no page when the stream begins: the media player starts once it is shown", async () => {
    mediaPage();
    vi.stubGlobal("VideoDecoder", undefined);
    const s = new RemotePlayStream(options());
    // The canvas is on no page (another screen is up while the console wakes).
    (s.canvas as unknown as { parentElement: unknown }).parentElement = null;
    await s.start();
    const p = s as unknown as {
      mse: { element: object } | null;
      onVideo(kind: number, payload: Uint8Array, recv: number, engineAt: number): void;
    };
    // The codec header and a keyframe arrive: nothing can show them yet, and nothing throws.
    expect(() => open(s, false)).not.toThrow();
    expect(() => p.onVideo(1, Uint8Array.from([0, 0, 0, 1, 0x65, 1, 2, 3]), 0, NaN)).not.toThrow();
    expect(p.mse).toBeNull();
    // The Play screen comes up and mounts the picture: the media player starts now.
    const kids: object[] = [];
    const host = {
      appendChild(c: { parentElement: unknown }) {
        kids.push(c);
        c.parentElement = host;
      },
      append(c: object) {
        kids.push(c);
      },
      removeChild() {},
    };
    s.mount(host as unknown as HTMLElement);
    expect(p.mse).not.toBeNull();
    expect(kids).toContain(p.mse?.element);
    s.stop();
    vi.restoreAllMocks();
  });

  it("the media player shows the picture: a clip of the empty canvas is not recorded, and a shot waits for its video", async () => {
    failingDecoders();
    mediaPage();
    const s = new RemotePlayStream({ ...options(), decoding: "mse" });
    await s.start();
    open(s, false);
    await settle();
    const p = s as unknown as { mse: { element: { querySelector?: unknown } }; decoded: number };
    expect(p.mse).not.toBeNull();
    p.decoded = 5;
    (s.canvas as unknown as { captureStream: () => object }).captureStream = () => ({});
    expect(s.captureMedia(30)).toBeNull();
    // The player's <video> has no picture yet (no size): no shot, rather than a blank one.
    p.mse.element.querySelector = () => ({ videoWidth: 0, videoHeight: 0 });
    expect(await s.snapshot()).toBeNull();
    s.stop();
    vi.restoreAllMocks();
  });

  it("#720: no Opus in WebCodecs or MSE: the WebAssembly decoder feeds the same worklet", async () => {
    mediaPage();
    vi.stubGlobal("AudioDecoder", undefined);
    vi.stubGlobal("Worker", undefined);
    const s = new RemotePlayStream(options());
    await s.start();
    await settle();
    const p = s as unknown as {
      onAudio(kind: number, payload: Uint8Array, whole: ArrayBuffer): void;
      wasmAudio: boolean;
      soundUnavailable: boolean;
    };
    const header = new Uint8Array(14);
    header[0] = 2;
    new DataView(header.buffer).setUint32(2, 48000);
    new DataView(header.buffer).setUint32(6, 480);
    p.onAudio(3, header, new ArrayBuffer(0));
    expect(p.wasmAudio).toBe(true);
    for (const [i, pk] of OPUS_SINE_PACKETS.entries()) {
      p.onAudio(4, new Uint8Array([0, i, ...pk]), new ArrayBuffer(0));
      if (i === 2) await settle(); // the module loads meanwhile
    }
    const sent = () =>
      nodes[0].port.sent.filter((m) => !!m && typeof m === "object" && "planes" in m) as Array<{ planes: Float32Array[] }>;
    // On a busy computer the module is still loading here; the packets wait for it.
    await vi.waitFor(() => expect(sent().length).toBeGreaterThanOrEqual(18), { timeout: 20_000 });
    const played = sent();
    expect(played.every((m) => m.planes.length === 2 && m.planes[0].length === 480)).toBe(true);
    expect(p.soundUnavailable).toBe(false);
    s.stop();
    vi.restoreAllMocks();
  }, 30_000);

  it("on HEVC: ends the stream with no error and asks for H.264 next time", async () => {
    failingDecoders();
    const errors: string[] = [];
    const onHevcFailed = vi.fn();
    const o = { ...options(), onHevcFailed, onError: (e: { code: string }) => errors.push(e.code) };
    const s = new RemotePlayStream(o);
    await s.start();
    open(s, true);
    await settle();
    expect(onHevcFailed).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    expect(o.phases[o.phases.length - 1]).toBe("ended");
  });
});

// #996: the page skipped to the next keyframe (up to a second of frozen picture) the moment the
// decoder had more than a couple of frames waiting. A page held up for a few frames hands them
// over in one go, and a decoder that keeps up has worked through them a moment later.
describe("RemotePlayStream with frames waiting in its decoder (#996)", () => {
  const DELTA = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
  const KEY = new Uint8Array([0, 0, 0, 1, 0x65, 0x88]);
  const FRAME_MS = 1000 / 60;

  /** A stream whose decoder is a fake with a queue the test sets, on a clock the test moves. */
  const playing = async () => {
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        constructor(readonly init: { type: string; timestamp: number }) {}
      },
    );
    const clock = { now: 1000 };
    const s = new RemotePlayStream({ ...options(), lowLatency: true });
    await s.start();
    const ws = sockets[sockets.length - 1] as unknown as { send: (m: string) => void; onopen?: () => void };
    const sent: string[] = [];
    ws.send = (m) => sent.push(m);
    ws.onopen?.();
    const spy = vi.spyOn(performance, "now").mockImplementation(() => clock.now);
    const fed: string[] = [];
    const decoder = { state: "configured", decodeQueueSize: 0, decode: (c: { init: { type: string } }) => fed.push(c.init.type), close() {} };
    const inner = s as unknown as {
      video: unknown;
      sawKey: boolean;
      behindSkips: number;
      behindFrames: number;
      backlog?: { avoided: number };
      onVideo: (kind: number, payload: Uint8Array, recv: number, engineAt: number) => void;
    };
    inner.video = decoder;
    inner.sawKey = true;
    /** One frame arrives `afterMs` later, with `queue` frames waiting in the decoder. */
    const frame = (queue: number, afterMs = FRAME_MS, payload = DELTA) => {
      clock.now += afterMs;
      decoder.decodeQueueSize = queue;
      inner.onVideo(1, payload, clock.now, NaN);
    };
    const keyframesAsked = () => sent.filter((m) => m.includes('"keyframe"')).length;
    const end = async () => {
      spy.mockRestore();
      s.stop();
      await flush();
    };
    return { inner, fed, frame, keyframesAsked, end };
  };

  it("decodes a burst the decoder works through, with no skip", async () => {
    const p = await playing();
    p.frame(0);
    // The page was held up for 100 ms: the six frames that waited arrive together.
    p.frame(1, 100);
    for (const q of [2, 3, 4, 5, 6]) p.frame(q, 0);
    // The decoder has time to spare and empties its queue over the next frames.
    for (const q of [5, 4, 3, 2, 1, 0]) p.frame(q);
    expect(p.inner.behindSkips).toBe(0);
    expect(p.inner.behindFrames).toBe(0);
    expect(p.fed).toHaveLength(13);
    expect(p.keyframesAsked()).toBe(0);
    expect(p.inner.backlog?.avoided).toBe(1);
    await p.end();
  });

  it("still skips to a keyframe when the decoder stays behind", async () => {
    const p = await playing();
    p.frame(0);
    // Too slow: the queue never comes back under the limit. A quarter of a second is enough.
    for (let i = 0; i < 15; i++) p.frame(5);
    expect(p.inner.behindSkips).toBe(1);
    expect(p.keyframesAsked()).toBeGreaterThanOrEqual(1);
    expect(p.inner.sawKey).toBe(false);
    const fedBefore = p.fed.length;
    expect(fedBefore).toBeLessThan(16);
    // Nothing more goes in until the keyframe; then the stream is back.
    p.frame(1);
    expect(p.fed).toHaveLength(fedBefore);
    expect(p.inner.behindFrames).toBeGreaterThan(0);
    p.frame(0, FRAME_MS, KEY);
    expect(p.fed[p.fed.length - 1]).toBe("key");
    expect(p.inner.behindSkips).toBe(1);
    expect(p.inner.backlog?.avoided).toBe(0);
    await p.end();
  });

  it("skips at once when half a second of frames is waiting", async () => {
    const p = await playing();
    p.frame(0);
    p.frame(31);
    expect(p.inner.behindSkips).toBe(1);
    expect(p.keyframesAsked()).toBe(1);
    await p.end();
  });

  it("does not count the page's own pauses against the decoder", async () => {
    const p = await playing();
    p.frame(0);
    // Held up twice in a row, 150 ms each: over the limit both times the page looked, but it
    // looked only twice, and the decoder emptied its queue right after.
    p.frame(4, 150);
    p.frame(4, 150);
    p.frame(1);
    expect(p.inner.behindSkips).toBe(0);
    expect(p.fed).toHaveLength(4);
    await p.end();
  });
});
