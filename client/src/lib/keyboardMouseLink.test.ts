import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KeyboardMouseLink } from "./keyboardMouseLink";
import type { KbmStatus } from "./kbmInput";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: unknown[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(m: unknown) {
    this.sent.push(m);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

describe("the PS5's mouse and keyboard with no stream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", globalThis);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("asks for the devices, hears the engine, and comes back after a drop", () => {
    const heard: Array<KbmStatus | null> = [];
    const link = new KeyboardMouseLink("ws://x");
    const stop = link.start((s) => heard.push(s));
    link.sender.setWant({ mouse: true, keyboard: true });
    expect(FakeSocket.all[0].sent[0]).toBe('{"kbm":{"on":true,"mouse":true,"keyboard":true}}');
    FakeSocket.all[0].onmessage?.({ data: '{"kbm":{"on":true,"mouse":true,"keyboard":true}}' });
    expect(heard[0]?.mouse).toBe(true);
    FakeSocket.all[0].close();
    expect(heard[1]).toBeNull();
    vi.advanceTimersByTime(2600);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1].sent).toContain('{"kbm":{"on":true,"mouse":true,"keyboard":true}}');

    stop();
    expect(FakeSocket.all[1].sent.slice(-1)[0]).toBe('{"kbm":{"on":false}}');
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("a drop with a button held does not press it again on the new socket", () => {
    const link = new KeyboardMouseLink("ws://x");
    const stop = link.start(() => {});
    link.sender.setWant({ mouse: true, keyboard: true });
    link.sender.button(0, true);
    link.sender.key("ShiftLeft", true);
    FakeSocket.all[0].close();
    expect(link.sender.holding).toBe(false);
    vi.advanceTimersByTime(2600);
    link.sender.move(5, 0);
    link.sender.flush();
    const r = FakeSocket.all[1].sent.filter((m): m is Uint8Array => m instanceof Uint8Array).slice(-1)[0];
    expect([r[1], r[2], r[3]]).toEqual([0, 0, 5]); // no button, no modifier, the motion
    stop();
  });
});
