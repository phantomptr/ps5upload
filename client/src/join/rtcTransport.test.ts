import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JoinClient, type JoinStage, type JoinStorage } from "../lib/joinClient";
import { IDLE_PAD } from "../lib/remotePlayStream";
import { endText } from "./JoinView";
import { fromB64url, knockPlan, type KnockPlan } from "../lib/room/knock";
import {
  DC_MAX,
  framePieces,
  fingerprintMatches,
  HUB_BACK_FOR_MS,
  HUB_BACK_WAIT_MS,
  hubSocketUrl,
  ICE_TIMEOUT_MS,
  LAST,
  MORE,
  NET_CLOSE,
  netFailure,
  parseInternetFragment,
  PING,
  PONG,
  prejoinHub,
  PREJOIN_KEEP_MS,
  Reassembler,
  resetPrejoin,
  rtcTransport,
  sdpFingerprint,
  STUN_SERVERS,
  trackCodecs,
  usefulCandidate,
  withKnockToken,
  type InternetInvite,
} from "./rtcTransport";

const FP = Array.from({ length: 32 }, (_, i) => (i * 7 + 16).toString(16).toUpperCase().padStart(2, "0")).join(":");
const ROOM = "AbCdEfGhIjKlMnOpQrStUv";
const KEY = "00112233445566778899aabbccddeeff";

describe("internet invite link", () => {
  it("reads room, key, fingerprint and hub from the fragment", () => {
    const inv = parseInternetFragment(`#room=${ROOM}&k=${KEY}&fp=${FP.toLowerCase()}&hub=hub.phantomptr.com`);
    expect(inv).toEqual({ room: ROOM, key: KEY, fp: FP, hub: "hub.phantomptr.com" });
    expect(parseInternetFragment(`room=${ROOM}&k=${KEY}&fp=${FP}&hub=127.0.0.1:8787`)?.hub).toBe("127.0.0.1:8787");
    expect(parseInternetFragment(`#room=${ROOM}&k=${KEY}&fp=${FP}&hub=[::1]:8787`)?.hub).toBe("[::1]:8787");
  });

  it("is not one without every part, or with a part that could point anywhere else", () => {
    const ok = { room: ROOM, k: KEY, fp: FP, hub: "hub.phantomptr.com" };
    const frag = (o: Record<string, string>) => `#${new URLSearchParams(o)}`;
    expect(parseInternetFragment("#i=00112233445566778899aabbccddeeff&n=Ann")).toBeNull();
    for (const k of Object.keys(ok)) {
      const missing: Record<string, string> = { ...ok };
      delete missing[k];
      expect(parseInternetFragment(frag(missing)), k).toBeNull();
    }
    for (const bad of [
      { room: "short" },
      { room: `${ROOM}/` },
      { k: "a b" },
      { fp: FP.slice(3) },
      { fp: FP.replace(/:/g, "") },
      { hub: "evil.example/ws?x=" },
      { hub: "user@evil.example" },
      { hub: "wss://evil.example" },
      { hub: "" },
    ]) {
      expect(parseInternetFragment(frag({ ...ok, ...bad })), JSON.stringify(bad)).toBeNull();
    }
  });

  it("uses wss:// for the hub, ws:// only to this computer", () => {
    expect(hubSocketUrl("hub.phantomptr.com")).toBe("wss://hub.phantomptr.com/ws");
    expect(hubSocketUrl("hub.example:9000")).toBe("wss://hub.example:9000/ws");
    expect(hubSocketUrl("127.0.0.1:8787")).toBe("ws://127.0.0.1:8787/ws");
    expect(hubSocketUrl("localhost:8787")).toBe("ws://localhost:8787/ws");
    expect(hubSocketUrl("[::1]:8787")).toBe("ws://[::1]:8787/ws");
    expect(hubSocketUrl("127.0.0.1.evil.example")).toBe("wss://127.0.0.1.evil.example/ws");
  });
});

describe("the candidates the page sends", () => {
  it("are the UDP ones with an address: the engine drops .local ones and has no TCP", () => {
    for (const ok of [
      "candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host generation 0",
      "candidate:2 1 UDP 1686052607 203.0.113.9 6000 typ srflx raddr 0.0.0.0 rport 0",
      "a=candidate:3 1 udp 1 2001:db8::1 7000 typ srflx",
      // A shape this does not know goes as before.
      "candidate:x",
    ]) {
      expect(usefulCandidate(ok), ok).toBe(true);
    }
    for (const no of [
      "candidate:4 1 udp 2122260223 0f3c1a2b-1111-4222-8333-944445555666.local 5001 typ host",
      "candidate:5 1 TCP 2105524479 192.0.2.1 9 typ host tcptype active",
      "candidate:6 1 tcp 1 203.0.113.9 443 typ srflx tcptype passive",
    ]) {
      expect(usefulCandidate(no), no).toBe(false);
    }
  });
});

describe("the answer's fingerprint", () => {
  const sdp = (lines: string[]) => ["v=0", "o=- 1 2 IN IP4 0.0.0.0", "s=-", ...lines, "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", ""].join("\r\n");

  it("is read from a=fingerprint:sha-256 and compared without case", () => {
    const s = sdp([`a=fingerprint:sha-256 ${FP.toLowerCase()}`]);
    expect(sdpFingerprint(s)).toBe(FP);
    expect(fingerprintMatches(s, FP)).toBe(true);
    expect(fingerprintMatches(s, FP.toLowerCase())).toBe(true);
    // Session level and media level, the same certificate: fine.
    expect(fingerprintMatches(sdp([`a=fingerprint:sha-256 ${FP}`, `a=fingerprint:SHA-256 ${FP.toLowerCase()}`]), FP)).toBe(true);
  });

  it("refuses another certificate, none, two, or another hash", () => {
    const other = FP.replace(/^../, "FF");
    expect(fingerprintMatches(sdp([`a=fingerprint:sha-256 ${other}`]), FP)).toBe(false);
    expect(fingerprintMatches(sdp([]), FP)).toBe(false);
    expect(fingerprintMatches(sdp([`a=fingerprint:sha-256 ${FP}`, `a=fingerprint:sha-256 ${other}`]), FP)).toBe(false);
    expect(fingerprintMatches(sdp([`a=fingerprint:sha-256 ${FP}`, `a=fingerprint:sha-1 AA:BB`]), FP)).toBe(false);
    expect(fingerprintMatches(sdp([`a=fingerprint:sha-256 ${FP}x`]), FP)).toBe(false);
  });
});

describe("data-channel framing (join_net/chunk.rs)", () => {
  it("cuts messages of every size into pieces of at most 16 KiB and puts them back whole", () => {
    for (const len of [0, 1, DC_MAX - 2, DC_MAX - 1, DC_MAX, 3 * (DC_MAX - 1), 3 * (DC_MAX - 1) + 1, 200_000]) {
      const msg = Uint8Array.from({ length: len }, (_, i) => (i * 7 + len) & 0xff);
      const parts = framePieces(msg);
      expect(parts.length, String(len)).toBe(Math.max(1, Math.ceil(len / (DC_MAX - 1))));
      expect(parts.every((p) => p.length <= DC_MAX)).toBe(true);
      expect(parts.slice(0, -1).every((p) => p[0] === MORE)).toBe(true);
      expect(parts[parts.length - 1][0]).toBe(LAST);
      const r = new Reassembler();
      let got: ArrayBuffer | null = null;
      parts.forEach((p, i) => {
        const piece = r.push(p.buffer);
        if (piece.kind === "partial") expect(i).toBeLessThan(parts.length - 1);
        else if (piece.kind === "message") got = piece.data;
        else throw new Error(piece.kind);
      });
      expect(new Uint8Array(got!)).toEqual(msg);
    }
  });

  it("a pad frame goes as one piece behind 0x00", () => {
    const pad = Uint8Array.from([1, 2, 3, 4, 5, 6]);
    expect(framePieces(pad)).toEqual([Uint8Array.from([LAST, 1, 2, 3, 4, 5, 6])]);
  });

  it("pings and pongs carry eight bytes; a bad header or an oversize message is refused", () => {
    const r = new Reassembler(100);
    const eight = [1, 2, 3, 4, 5, 6, 7, 8];
    expect(r.push(Uint8Array.from([PING, ...eight]))).toEqual({ kind: "ping", data: Uint8Array.from(eight) });
    expect(r.push(Uint8Array.from([PONG, ...eight]))).toEqual({ kind: "pong", data: Uint8Array.from(eight) });
    expect(r.push(Uint8Array.from([PING, 1, 2]))).toEqual({ kind: "error", why: "ping_size" });
    expect(r.push(Uint8Array.from([0x7f, 1]))).toEqual({ kind: "error", why: "header" });
    expect(r.push(new Uint8Array(0))).toEqual({ kind: "error", why: "empty" });
    const half = new Uint8Array(61);
    half[0] = MORE;
    expect(r.push(half).kind).toBe("partial");
    expect(r.push(half)).toEqual({ kind: "error", why: "too_big" });
    // Starts over clean after a refusal.
    expect(new Uint8Array((r.push(Uint8Array.from([LAST, 9])) as { data: ArrayBuffer }).data)).toEqual(Uint8Array.from([9]));
  });
});

describe("what the guest is told", () => {
  const tr = ((_key: string, vars?: Record<string, string | number> | string, fallback?: string) => {
    const text = typeof vars === "string" ? vars : (fallback ?? _key);
    const v = typeof vars === "object" ? vars : {};
    return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? String(v[k]) : m));
  }) as Parameters<typeof endText>[0];

  it("no direct path: the networks, Wi-Fi, UPnP", () => {
    expect(endText(tr, { kind: "ended", why: "no_direct" }, "Ann")).toBe(
      "A direct connection isn't possible from this network (both sides' routers are strict). Try Wi-Fi instead of mobile data, or ask the host to turn on UPnP.",
    );
  });

  it("a link that is not the host's", () => {
    expect(endText(tr, { kind: "ended", why: "mismatch" }, "Ann")).toBe("This link doesn't match the host; ask them for a new one.");
    expect(endText(tr, { kind: "ended", why: "no_room" }, "Ann")).toContain("Ask Ann for a new link");
  });

  it("a channel dropped while waiting: the internet advice, not the LAN's", () => {
    expect(endText(tr, { kind: "ended", why: "lost" }, "Ann", true)).toBe(
      "The connection to Ann dropped. Check your internet connection, then ask again.",
    );
    expect(endText(tr, { kind: "ended", why: "lost" }, "Ann")).toContain("same network");
  });

  it("a close carries its reason only with the transport's code", () => {
    expect(netFailure({ code: NET_CLOSE, reason: "net:no_direct" })).toBe("no_direct");
    expect(netFailure({ code: 1006, reason: "net:no_direct" })).toBeNull();
    expect(netFailure({ code: NET_CLOSE, reason: "net:whatever" })).toBeNull();
    expect(netFailure(undefined)).toBeNull();
  });
});

// ── The transport against fakes of the hub socket and RTCPeerConnection ────────────────────────

class FakeHub {
  static all: FakeHub[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  onopen: (() => void) | null = null;
  onclose: ((e?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly url: string) {
    FakeHub.all.push(this);
  }
  send(d: string) {
    this.sent.push(JSON.parse(d) as Record<string, unknown>);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }
  /** The hub closing the socket with a code (1001: it is shutting down). */
  closeWith(code: number) {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(v: unknown) {
    this.onmessage?.({ data: JSON.stringify(v) });
  }
  signals(type: string) {
    return this.sent.filter((m) => m.t === "signal" && (m.data as { type?: string }).type === type);
  }
}

class FakeChannel {
  readyState = "connecting";
  binaryType = "blob";
  sent: Array<string | Uint8Array> = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(
    readonly label: string,
    readonly init: RTCDataChannelInit | undefined,
  ) {}
  send(d: string | Uint8Array) {
    this.sent.push(typeof d === "string" ? d : Uint8Array.from(d));
  }
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
  open() {
    this.readyState = "open";
    this.onopen?.();
  }
  recv(d: string | Uint8Array) {
    this.onmessage?.({ data: typeof d === "string" ? d : d.slice().buffer });
  }
  get binary() {
    return this.sent.filter((s): s is Uint8Array => typeof s !== "string");
  }
  get texts() {
    return this.sent.filter((s): s is string => typeof s === "string").map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

class FakePC {
  static all: FakePC[] = [];
  iceConnectionState = "new";
  channel: FakeChannel | null = null;
  remote: RTCSessionDescriptionInit | null = null;
  candidates: RTCIceCandidateInit[] = [];
  localDescription: { type: string; sdp: string } | null = null;
  closed = false;
  onicecandidate: ((e: { candidate: { candidate: string; sdpMid: string | null } | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ontrack: ((e: unknown) => void) | null = null;
  /** The video transceivers the page added: kind, init, the codecs it preferred. */
  transceivers: Array<{ kind: string; init: unknown; prefs: unknown[] | null }> = [];
  constructor(readonly config: RTCConfiguration) {
    FakePC.all.push(this);
  }
  addTransceiver(kind: string, init: unknown) {
    const t = { kind, init, prefs: null as unknown[] | null };
    this.transceivers.push(t);
    return { setCodecPreferences: (c: unknown[]) => (t.prefs = c) };
  }
  createDataChannel(label: string, init?: RTCDataChannelInit) {
    this.channel = new FakeChannel(label, init);
    return this.channel;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\nOFFER\r\n" };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
  }
  async setRemoteDescription(d: RTCSessionDescriptionInit) {
    this.remote = d;
  }
  async addIceCandidate(c: RTCIceCandidateInit) {
    this.candidates.push(c);
  }
  close() {
    this.closed = true;
  }
  ice(s: string) {
    this.iceConnectionState = s;
    this.oniceconnectionstatechange?.();
  }
}

const INV: InternetInvite = { room: ROOM, key: KEY, fp: FP, hub: "127.0.0.1:8787" };
const answer = (fp = FP) => ({ type: "answer", sdp: `v=0\r\na=fingerprint:sha-256 ${fp}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n` });

function transport(video = false) {
  return rtcTransport(INV, {
    WebSocketImpl: FakeHub as unknown as typeof WebSocket,
    PeerConnection: FakePC as unknown as typeof RTCPeerConnection,
    video,
  });
}

class MemStorage implements JoinStorage {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

describe("the WebRTC transport", () => {
  let stages: JoinStage[];
  let frames: ArrayBuffer[];

  beforeEach(() => {
    vi.useFakeTimers();
    resetPrejoin();
    FakeHub.all = [];
    FakePC.all = [];
    stages = [];
    frames = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function client(storage = new MemStorage()) {
    return new JoinClient({
      url: "ws://127.0.0.1:8787/ws",
      invite: KEY,
      name: "Ben",
      readPad: () => ({ ...IDLE_PAD }),
      onStage: (s) => stages.push(s),
      onFrame: (d) => frames.push(d),
      storage,
      WebSocketImpl: transport(),
      now: () => Date.now(),
      raf: () => 0,
      cancelRaf: () => {},
    });
  }

  /** Hub joined, offer made, answer in, channel open: the session's hello is on the channel. */
  async function connect(n: number) {
    await vi.advanceTimersByTimeAsync(0);
    const hub = FakeHub.all[n];
    expect(hub.url).toBe("ws://127.0.0.1:8787/ws");
    hub.open();
    expect(hub.sent[0]).toEqual({ v: 1, t: "join", room: ROOM });
    hub.say({ t: "joined", gid: "G" });
    await vi.advanceTimersByTimeAsync(0);
    const pc = FakePC.all[n];
    return { hub, pc, dc: pc.channel! };
  }

  it("offers over the hub, checks the answer, and runs the session over the channel", async () => {
    const c = client();
    c.start();
    const { hub, pc, dc } = await connect(0);
    expect(pc.config.iceServers).toEqual([{ urls: STUN_SERVERS }]);
    expect(dc.label).toBe("join");
    expect(dc.init).toEqual({ ordered: true });
    expect(dc.binaryType).toBe("arraybuffer");
    expect(hub.signals("offer")).toEqual([{ t: "signal", to: "host", data: { type: "offer", sdp: "v=0\r\nOFFER\r\n" } }]);
    pc.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host", sdpMid: "0" } });
    // What the engine can't use is not sent: each candidate is a signal the hub counts.
    pc.onicecandidate?.({ candidate: { candidate: "candidate:7 1 udp 1 0f3c1a2b-1111-4222-8333-944445555666.local 5001 typ host generation 0", sdpMid: "0" } });
    pc.onicecandidate?.({ candidate: { candidate: "candidate:8 1 TCP 1 192.0.2.1 9 typ host tcptype active", sdpMid: "0" } });
    pc.onicecandidate?.({ candidate: null });
    expect(hub.signals("candidate")).toEqual([
      { t: "signal", to: "host", data: { type: "candidate", candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host", sdpMid: "0" } },
    ]);
    // A candidate before the answer waits for it.
    hub.say({ t: "signal", from: "host", data: { type: "candidate", candidate: "candidate:2 1 udp 1 198.51.100.7 6000 typ srflx", sdpMid: "0", sdpMLineIndex: 0 } });
    hub.say({ t: "signal", from: "host", data: answer(FP.toLowerCase()) });
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.remote?.type).toBe("answer");
    expect(pc.candidates.map((x) => x.candidate)).toEqual(["candidate:2 1 udp 1 198.51.100.7 6000 typ srflx"]);

    dc.open();
    // Open: the hub is left (the media is peer to peer), the hello goes on the channel.
    expect(hub.sent[hub.sent.length - 1]).toEqual({ t: "leave" });
    expect(dc.texts[0]).toEqual({ hello: { name: "Ben", invite: KEY } });
    dc.recv(JSON.stringify({ stage: "asking" }));
    expect(stages[stages.length - 1]).toEqual({ kind: "asking" });
    dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "TOKEN-1", hevc: false }));
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 2, hevc: false });

    // The engine's ping is answered at once with the same 8 bytes.
    dc.recv(Uint8Array.from([PING, 1, 2, 3, 4, 5, 6, 7, 8]));
    expect(dc.binary.some((b) => b.length === 9 && b[0] === PONG && b[8] === 8)).toBe(true);
    // A picture in three pieces comes out whole.
    const pic = Uint8Array.from({ length: 40_000 }, (_, i) => i & 0xff);
    for (const p of framePieces(pic)) dc.recv(p);
    expect(frames).toHaveLength(1);
    expect(new Uint8Array(frames[0])).toEqual(pic);
    // The pad goes behind 0x00.
    c.sendPad(true);
    const pad = dc.binary.filter((b) => b[0] === LAST);
    expect(pad.length).toBeGreaterThan(0);
    expect(pad[pad.length - 1][1]).toBe(0x01);
    c.stop();
  });

  it("refuses an answer with another certificate: everything closed, the link's error", async () => {
    const storage = new MemStorage();
    const c = client(storage);
    c.start();
    const { hub, pc } = await connect(0);
    hub.say({ t: "signal", from: "host", data: answer(FP.replace(/^../, "FF")) });
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.remote).toBeNull();
    expect(pc.closed).toBe(true);
    expect(hub.closed).toBe(true);
    expect(hub.sent[hub.sent.length - 1]).toEqual({ t: "leave" });
    expect(stages[stages.length - 1]).toEqual({ kind: "ended", why: "mismatch" });
    // No second try.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeHub.all).toHaveLength(1);
  });

  it("ICE that does not connect in time: the network message, and the hub is told", async () => {
    const c = client();
    c.start();
    const { hub, pc } = await connect(0);
    hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(ICE_TIMEOUT_MS - 100);
    expect(stages[stages.length - 1]).toEqual({ kind: "connecting" });
    await vi.advanceTimersByTimeAsync(200);
    expect(stages[stages.length - 1]).toEqual({ kind: "ended", why: "no_direct" });
    expect(hub.sent[hub.sent.length - 1]).toEqual({ t: "leave" });
    expect(pc.closed).toBe(true);
  });

  it("ICE failed: the same message at once", async () => {
    const c = client();
    c.start();
    const { hub, pc } = await connect(0);
    hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    pc.ice("failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(stages[stages.length - 1]).toEqual({ kind: "ended", why: "no_direct" });
    expect(hub.sent[hub.sent.length - 1]).toEqual({ t: "leave" });
  });

  it("a hub that restarts (1001) before the answer: tried again until the host's room is back", async () => {
    const c = client();
    c.start();
    const first = await connect(0);
    first.hub.closeWith(1001);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.pc.closed).toBe(true);
    expect(stages[stages.length - 1]).toEqual({ kind: "connecting" });
    // Back, but the host has not opened its room again yet: wait and try once more.
    await vi.advanceTimersByTimeAsync(HUB_BACK_WAIT_MS);
    expect(FakeHub.all).toHaveLength(2);
    FakeHub.all[1].open();
    expect(FakeHub.all[1].sent[0]).toEqual({ v: 1, t: "join", room: ROOM });
    FakeHub.all[1].say({ t: "error", why: "no_room" });
    await vi.advanceTimersByTimeAsync(HUB_BACK_WAIT_MS);
    expect(FakeHub.all).toHaveLength(3);
    const hub = FakeHub.all[2];
    hub.open();
    hub.say({ t: "joined", gid: "G2" });
    await vi.advanceTimersByTimeAsync(0);
    // Each try made its peer connection while the hub connected; the one that met no room closed
    // its own.
    expect(FakePC.all).toHaveLength(3);
    expect(FakePC.all[1].closed).toBe(true);
    const pc = FakePC.all[2];
    const dc = pc.channel!;
    expect(hub.signals("offer")).toHaveLength(1);
    hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.remote?.type).toBe("answer");
    dc.open();
    expect(dc.texts[0]).toEqual({ hello: { name: "Ben", invite: KEY } });
    c.stop();
  });

  it("a hub that stays away, or closes without 1001: the hub message", async () => {
    const c = client();
    c.start();
    const { hub } = await connect(0);
    hub.closeWith(1001);
    for (let n = 1; ; n++) {
      await vi.advanceTimersByTimeAsync(HUB_BACK_WAIT_MS);
      const last = stages[stages.length - 1];
      if (last.kind === "ended") break;
      expect(n * HUB_BACK_WAIT_MS).toBeLessThanOrEqual(HUB_BACK_FOR_MS + HUB_BACK_WAIT_MS);
      // Each try's socket goes away the same way.
      FakeHub.all[FakeHub.all.length - 1].closeWith(1001);
    }
    expect(stages[stages.length - 1]).toEqual({ kind: "ended", why: "no_hub" });

    FakeHub.all = [];
    FakePC.all = [];
    stages = [];
    const c2 = client();
    c2.start();
    const two = await connect(0);
    two.hub.closeWith(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(stages[stages.length - 1]).toEqual({ kind: "ended", why: "no_hub" });
  });

  it("the hub gone after the answer: ICE carries on without it", async () => {
    const c = client();
    c.start();
    const { hub, pc, dc } = await connect(0);
    hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    hub.closeWith(1001);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pc.closed).toBe(false);
    dc.open();
    expect(dc.texts[0]).toEqual({ hello: { name: "Ben", invite: KEY } });
    c.stop();
  });

  it("the hub's answers: no room, full, the engine's bye", async () => {
    for (const [msg, why] of [
      [{ t: "error", why: "no_room" }, "no_room"],
      [{ t: "error", why: "room_full" }, "net_full"],
      // 13.1.10: this network already holds its share of the room's places.
      [{ t: "error", why: "too_many_seats" }, "too_many_seats"],
      [{ t: "signal", from: "host", data: { type: "bye", why: "full" } }, "net_full"],
      [{ t: "signal", from: "host", data: { type: "bye", why: "offer" } }, "offer"],
    ] as const) {
      FakeHub.all = [];
      FakePC.all = [];
      stages = [];
      const c = client();
      c.start();
      await connect(0);
      FakeHub.all[0].say(msg);
      await vi.advanceTimersByTimeAsync(0);
      expect(stages[stages.length - 1], JSON.stringify(msg)).toEqual({ kind: "ended", why });
    }
  });

  it("makes the offer while the hub connects, and sends it with the candidates found meanwhile once joined", async () => {
    const c = client();
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    // The hub not open yet: the peer connection and its offer are made already.
    const hub = FakeHub.all[0];
    const pc = FakePC.all[0];
    expect(pc).toBeDefined();
    expect(pc.localDescription?.type).toBe("offer");
    pc.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host", sdpMid: "0" } });
    pc.onicecandidate?.({ candidate: { candidate: "candidate:2 1 udp 1 203.0.113.9 6000 typ srflx", sdpMid: "0" } });
    expect(hub.sent).toEqual([]);
    hub.open();
    expect(hub.sent).toEqual([{ v: 1, t: "join", room: ROOM }]);
    hub.say({ t: "joined", gid: "G" });
    await vi.advanceTimersByTimeAsync(0);
    // The offer first, then what was found, in order; later candidates as they come.
    pc.onicecandidate?.({ candidate: { candidate: "candidate:3 1 udp 1 198.51.100.1 7000 typ srflx", sdpMid: "0" } });
    expect(hub.sent.slice(1).map((m) => (m.data as { type: string; candidate?: string }).candidate ?? (m.data as { type: string }).type)).toEqual([
      "offer",
      "candidate:1 1 udp 1 192.0.2.1 5000 typ host",
      "candidate:2 1 udp 1 203.0.113.9 6000 typ srflx",
      "candidate:3 1 udp 1 198.51.100.1 7000 typ srflx",
    ]);
    // The ICE timeout runs from the offer, as before.
    await vi.advanceTimersByTimeAsync(ICE_TIMEOUT_MS - 100);
    expect(stages[stages.length - 1]).toEqual({ kind: "connecting" });
    c.stop();
  });

  it("takes the hub socket the page opened early, joined already: the offer goes at once", async () => {
    prejoinHub(INV, { WebSocketImpl: FakeHub as unknown as typeof WebSocket });
    const early = FakeHub.all[0];
    expect(early.url).toBe("ws://127.0.0.1:8787/ws");
    early.open();
    expect(early.sent).toEqual([{ v: 1, t: "join", room: ROOM }]);
    early.say({ t: "joined", gid: "G" });
    // The friend reads the page, types a name, presses Join.
    await vi.advanceTimersByTimeAsync(20_000);
    const c = client();
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeHub.all).toHaveLength(1);
    const pc = FakePC.all[0];
    expect(early.signals("offer")).toEqual([{ t: "signal", to: "host", data: { type: "offer", sdp: "v=0\r\nOFFER\r\n" } }]);
    early.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.remote?.type).toBe("answer");
    pc.channel!.open();
    expect(early.sent[early.sent.length - 1]).toEqual({ t: "leave" });
    expect(pc.channel!.texts[0]).toEqual({ hello: { name: "Ben", invite: KEY } });
    // A resume later makes its own connection: the early socket was the first try's.
    c.stop();
  });

  it("an early socket still connecting is taken as it is; one the hub refused or that waited too long is not", async () => {
    // Still connecting when Join is pressed (a reload that resumes at once).
    prejoinHub(INV, { WebSocketImpl: FakeHub as unknown as typeof WebSocket });
    const c = client();
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeHub.all).toHaveLength(1);
    FakeHub.all[0].open();
    expect(FakeHub.all[0].sent).toEqual([{ v: 1, t: "join", room: ROOM }]);
    FakeHub.all[0].say({ t: "joined", gid: "G" });
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeHub.all[0].signals("offer")).toHaveLength(1);
    c.stop();

    // No room (yet): a fresh try asks again, and says so if it is still not there.
    FakeHub.all = [];
    FakePC.all = [];
    prejoinHub(INV, { WebSocketImpl: FakeHub as unknown as typeof WebSocket });
    FakeHub.all[0].open();
    FakeHub.all[0].say({ t: "error", why: "no_room" });
    const c2 = client();
    c2.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeHub.all).toHaveLength(2);
    expect(FakeHub.all[0].closed).toBe(true);
    c2.stop();

    // Not taken in time: it leaves the room and closes.
    FakeHub.all = [];
    prejoinHub(INV, { WebSocketImpl: FakeHub as unknown as typeof WebSocket });
    FakeHub.all[0].open();
    FakeHub.all[0].say({ t: "joined", gid: "G" });
    await vi.advanceTimersByTimeAsync(PREJOIN_KEEP_MS);
    expect(FakeHub.all[0].sent[FakeHub.all[0].sent.length - 1]).toEqual({ t: "leave" });
    expect(FakeHub.all[0].closed).toBe(true);
    const c3 = client();
    c3.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeHub.all).toHaveLength(2);
    c3.stop();
  });

  it("leaving is said before the connection goes, not cut off with it", async () => {
    const c = client();
    c.start();
    const { hub, pc, dc } = await connect(0);
    hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    dc.open();
    dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "TOKEN-1", hevc: false }));
    c.leave();
    expect(dc.texts[dc.texts.length - 1]).toEqual({ leave: 1 });
    // The channel closes at once (it delivers what it holds first); the connection waits for that.
    expect(dc.readyState).toBe("closed");
    expect(pc.closed).toBe(false);
    expect(stages[stages.length - 1]).toEqual({ kind: "ended", why: "left" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pc.closed).toBe(true);
  });

  it("a channel drop re-signals through the hub and resumes with the token", async () => {
    const c = client();
    c.start();
    const first = await connect(0);
    first.hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    first.dc.open();
    first.dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "TOKEN-1", hevc: false }));
    first.dc.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(stages[stages.length - 1].kind).toBe("reconnecting");
    // The next try: a new hub connection, a new offer, the hello with the resume token.
    await vi.advanceTimersByTimeAsync(300);
    const again = await connect(1);
    expect(again.hub.signals("offer")).toHaveLength(1);
    again.hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    again.dc.open();
    expect(again.dc.texts[0]).toEqual({ hello: { name: "Ben", invite: KEY, resume: "TOKEN-1" } });
    again.dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "TOKEN-1", hevc: false }));
    expect(stages[stages.length - 1]).toEqual({ kind: "joined", player: 2, hevc: false });
    c.stop();
  });
});

describe("Play Rooms knocks over the hub", () => {
  let stages: JoinStage[];
  beforeEach(() => {
    vi.useFakeTimers();
    resetPrejoin();
    FakeHub.all = [];
    FakePC.all = [];
    stages = [];
  });
  afterEach(() => vi.useRealTimers());

  function knocker(secret: { pw?: string; pass?: string } | null, pk: string | null, stale?: { hello: Record<string, unknown>; secret: { pw?: string } | null; drop: () => void }) {
    const lobby: InternetInvite = { room: ROOM, key: "", fp: "", hub: "127.0.0.1:8787" };
    const c = new JoinClient({
      url: "ws://127.0.0.1:8787/ws",
      invite: null,
      name: "Jo",
      readPad: () => ({ ...IDLE_PAD }),
      onStage: (s) => stages.push(s),
      storage: new MemStorage(),
      WebSocketImpl: rtcTransport(lobby, {
        WebSocketImpl: FakeHub as unknown as typeof WebSocket,
        PeerConnection: FakePC as unknown as typeof RTCPeerConnection,
        knock: { hello: { knock: { via: "rooms", name: "Jo", device: "D", client: "web", ver: "13.0.0" } }, secret, pk, ...(stale ? { stale } : {}) },
      }),
      now: () => Date.now(),
      raf: () => 0,
      cancelRaf: () => {},
    });
    c.start();
    return c;
  }

  it("knocks first, offers only after ok, and shows the wait as asking", async () => {
    knocker(null, null);
    await vi.advanceTimersByTimeAsync(0);
    const hub = FakeHub.all[0];
    hub.open();
    hub.say({ t: "joined", gid: "G1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.sent[1]).toEqual({ t: "signal", to: "host", data: { knock: { via: "rooms", name: "Jo", device: "D", client: "web", ver: "13.0.0" } } });
    // The seat the engine holds after ok: the hello resumes it.
    expect(JSON.parse(withKnockToken(JSON.stringify({ hello: { name: "Jo" } }), "T1"))).toEqual({ hello: { name: "Jo", resume: "T1" } });
    expect(withKnockToken("{\"ping\":1}", "T1")).toBe("{\"ping\":1}");
    // A dropped connection knocks again: the engine gave up the place the session's own token
    // names when it seated this knock, so the hello goes with the new one.
    expect(JSON.parse(withKnockToken(JSON.stringify({ hello: { name: "Jo", resume: "OLD" } }), "T2"))).toEqual({ hello: { name: "Jo", resume: "T2" } });
    expect(hub.signals("offer")).toEqual([]);
    hub.say({ t: "signal", from: "host", data: { knock: "wait" } });
    expect(stages[stages.length - 1]).toEqual({ kind: "asking" });
    // A limit on knocks is waited out quietly, then the knock goes again.
    hub.say({ t: "error", why: "rate_limited", retry_s: 2 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(hub.sent.filter((m) => (m.data as { knock?: unknown } | undefined)?.knock && typeof (m.data as { knock: unknown }).knock === "object")).toHaveLength(2);
    hub.say({ t: "signal", from: "host", data: { knock: "ok" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.signals("offer")).toHaveLength(1);
  });

  it("a friend pass the host no longer knows is dropped and the knock goes again as a plain ask, once", async () => {
    let dropped = 0;
    const plain = { knock: { via: "friends", name: "Jo" } };
    knocker({ pass: "p".repeat(43) }, null, { hello: plain, secret: null, drop: () => dropped++ });
    await vi.advanceTimersByTimeAsync(0);
    const hub = FakeHub.all[0];
    hub.open();
    hub.say({ t: "joined", gid: "G1" });
    await vi.advanceTimersByTimeAsync(0);
    hub.say({ t: "signal", from: "host", data: { knock: "no", why: "friend" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(dropped).toBe(1);
    expect(hub.sent[hub.sent.length - 1]).toEqual({ t: "signal", to: "host", data: plain });
    expect(stages.some((s) => s.kind === "refused")).toBe(false);
    // The plain ask is the host's to answer; a second "friend" is a no like any other.
    hub.say({ t: "signal", from: "host", data: { knock: "wait" } });
    expect(stages[stages.length - 1]).toEqual({ kind: "asking" });
    hub.say({ t: "signal", from: "host", data: { knock: "no", why: "friend" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(dropped).toBe(1);
    expect(stages[stages.length - 1].kind).toBe("refused");
  });

  it("a no ends it with the room's reason; a wrong password says how many tries are left", async () => {
    knocker(null, null);
    await vi.advanceTimersByTimeAsync(0);
    const hub = FakeHub.all[0];
    hub.open();
    hub.say({ t: "joined", gid: "G1" });
    await vi.advanceTimersByTimeAsync(0);
    hub.say({ t: "signal", from: "host", data: { knock: "no", why: "password", tries_left: 4 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(stages[stages.length - 1]).toEqual({ kind: "refused", why: "password", triesLeft: 4 });
    const tr = ((_k: string, _v: unknown, f: string) => f) as unknown as Parameters<typeof endText>[0];
    expect(endText(tr, stages[stages.length - 1], "Sam")).toBe("Wrong password. 4 tries left.");
  });

  it("a room found by its room code: code knock, password sealed with the code, password refusals as ever", async () => {
    const subtle = globalThis.crypto.subtle;
    const room = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const raw = new Uint8Array(await subtle.exportKey("raw", room.publicKey));
    const pk = btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    vi.useRealTimers();
    const run = async (plan: KnockPlan) => {
      FakeHub.all = [];
      stages = [];
      const c = new JoinClient({
        url: "ws://127.0.0.1:8787/ws",
        invite: null,
        name: "Jo",
        readPad: () => ({ ...IDLE_PAD }),
        onStage: (st) => stages.push(st),
        storage: new MemStorage(),
        WebSocketImpl: rtcTransport({ room: ROOM, key: "", fp: "", hub: "127.0.0.1:8787" }, {
          WebSocketImpl: FakeHub as unknown as typeof WebSocket,
          PeerConnection: FakePC as unknown as typeof RTCPeerConnection,
          knock: plan,
        }),
        now: () => Date.now(),
        raf: () => 0,
        cancelRaf: () => {},
      });
      c.start();
      await new Promise((r) => setTimeout(r, 0));
      const hub = FakeHub.all[0];
      hub.open();
      hub.say({ t: "joined", gid: "G1" });
      return hub;
    };
    const plan = knockPlan({ via: "rooms", name: "Jo", device: "D", client: "web", ver: "13.1.10", password: "hunter22", pass: null, pk: null, code: "K7P2Q9" });
    const hub = await run(plan);
    // The first knock: the code kind with a flag; neither the code nor the password in the clear.
    expect(hub.sent[1]).toMatchObject({ t: "signal", to: "host", data: { knock: { via: "code", code: true, name: "Jo" } } });
    expect(JSON.stringify(hub.sent)).not.toContain("K7P2Q9");
    expect(JSON.stringify(hub.sent)).not.toContain("hunter22");
    hub.say({ t: "signal", from: "host", data: { knock: "challenge", c: "AAAAAAAAAAAAAAAAAAAAAA", pk } });
    for (let i = 0; i < 50 && !hub.sent.some((m) => (m.data as { knock?: unknown } | undefined)?.knock === "sealed"); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const sealed = hub.sent.find((m) => (m.data as { knock?: unknown } | undefined)?.knock === "sealed");
    // Opened as the host engine does: the password and the code.
    const blob = fromB64url((sealed!.data as { blob: string }).blob)!;
    const eph = await subtle.importKey("raw", blob.slice(1, 66), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await subtle.deriveBits({ name: "ECDH", public: eph }, room.privateKey, 256);
    const hk = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    const info = new TextEncoder().encode("ps5upload room knock v1");
    const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(16), info }, hk, { name: "AES-GCM", length: 128 }, false, ["decrypt"]);
    const plain = JSON.parse(new TextDecoder().decode(await subtle.decrypt({ name: "AES-GCM", iv: blob.slice(66, 78) }, key, blob.slice(78))));
    expect(plain).toMatchObject({ secret: "hunter22", code: "K7P2Q9", gid: "G1" });
    // A wrong (or missing) password: the room's own password words.
    hub.say({ t: "signal", from: "host", data: { knock: "no", why: "password", tries_left: 2 } });
    await new Promise((r) => setTimeout(r, 0));
    const tr = ((_k: string, _v: unknown, f: string) => f) as unknown as Parameters<typeof endText>[0];
    expect(stages[stages.length - 1]).toEqual({ kind: "refused", why: "password", triesLeft: 2 });
    expect(endText(tr, stages[stages.length - 1], "Sam")).toBe("Wrong password. 2 tries left.");
    // A wrong room code: its own words.
    const hub2 = await run(knockPlan({ via: "rooms", name: "Jo", device: "D", client: "web", ver: "13.1.10", password: null, pass: null, pk: null, code: "ABCDEF" }));
    hub2.say({ t: "signal", from: "host", data: { knock: "no", why: "code" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(endText(tr, stages[stages.length - 1], "Sam")).toBe("That room code didn't work.");
  });

  it("passes the session's own refusals through, each with its own words", async () => {
    const tr = ((_k: string, _v: unknown, f: string) => f) as unknown as Parameters<typeof endText>[0];
    const want: Record<string, string> = {
      busy: "Too many people are asking to join this room right now. Try again in a moment.",
      slow_down: "Too many wrong room codes. Wait a minute, then try again.",
      unreachable: "Sam's computer couldn't reach their PS5. Try again in a moment.",
      old_helper: "Sam's PS5 needs an updated helper for Play Rooms.",
      expired: "Your place in the game was lost. Ask Sam to let you in again.",
      already_asking: "You're already asking Sam from this device. Wait for their answer.",
    };
    for (const [why, text] of Object.entries(want)) {
      FakeHub.all = [];
      stages = [];
      knocker(null, null);
      await vi.advanceTimersByTimeAsync(0);
      const hub = FakeHub.all[0];
      hub.open();
      hub.say({ t: "joined", gid: "G1" });
      await vi.advanceTimersByTimeAsync(0);
      hub.say({ t: "signal", from: "host", data: { knock: "no", why } });
      await vi.advanceTimersByTimeAsync(0);
      expect(stages[stages.length - 1]).toEqual({ kind: "refused", why });
      // (Knocked on a room, with no invite: "expired" is a place that was lost.)
      expect(endText(tr, stages[stages.length - 1], "Sam", true, false, true)).toBe(text);
    }
  });

  it("a full room says its own size; a room that closed is not an invite to renew", async () => {
    const tr = ((_k: string, _v: unknown, f: string) => f) as unknown as Parameters<typeof endText>[0];
    knocker(null, null);
    await vi.advanceTimersByTimeAsync(0);
    const hub = FakeHub.all[0];
    hub.open();
    hub.say({ t: "joined", gid: "G1" });
    await vi.advanceTimersByTimeAsync(0);
    hub.say({ t: "signal", from: "host", data: { knock: "no", why: "full", allowed: 2, in: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(stages[stages.length - 1]).toEqual({ kind: "refused", why: "full", allowed: 2 });
    expect(endText(tr, stages[stages.length - 1], "Sam")).toBe("The game is full: 2 players already.");
    // No size from an older engine: no number guessed.
    expect(endText(tr, { kind: "refused", why: "full" }, "Sam")).toBe("The game is full.");
    // The hub says the room is gone: a Rooms knock is told the room closed, an invite to ask again.
    const gone = { kind: "ended" as const, why: "no_room" as const };
    expect(endText(tr, gone, "Sam", true, false, true)).toBe("This room is closed.");
    expect(endText(tr, gone, "Sam", true)).toBe("This invite isn't open any more. Ask Sam for a new link.");
  });

  it("answers a challenge with the secret sealed to the room key", async () => {
    const subtle = globalThis.crypto.subtle;
    const room = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const raw = new Uint8Array(await subtle.exportKey("raw", room.publicKey));
    const pk = btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    vi.useRealTimers();
    knocker({ pw: "hunter22" }, pk);
    await new Promise((r) => setTimeout(r, 0));
    const hub = FakeHub.all[0];
    hub.open();
    hub.say({ t: "joined", gid: "G1" });
    hub.say({ t: "signal", from: "host", data: { knock: "challenge", c: "AAAAAAAAAAAAAAAAAAAAAA" } });
    for (let i = 0; i < 50 && !hub.sent.some((m) => (m.data as { knock?: unknown } | undefined)?.knock === "sealed"); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const sealed = hub.sent.find((m) => (m.data as { knock?: unknown } | undefined)?.knock === "sealed");
    expect(typeof (sealed?.data as { blob?: unknown })?.blob).toBe("string");
    expect(((sealed?.data as { blob: string }).blob).length).toBeGreaterThan(100);
  });
});

describe("the picture as a video track", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeHub.all = [];
    FakePC.all = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prefers H.264, then H.265, with their resends; nothing else", () => {
    const c = (mimeType: string) => ({ mimeType, clockRate: 90000 });
    const caps = { codecs: [c("video/VP8"), c("video/rtx"), c("video/H265"), c("video/H264"), c("video/AV1")], headerExtensions: [] };
    expect(trackCodecs(caps).map((x) => x.mimeType)).toEqual(["video/H264", "video/H265", "video/rtx"]);
    expect(trackCodecs(null)).toEqual([]);
  });

  /** A MediaStream as far as the transport uses it. */
  const fakeStream = () => {
    const tracks: unknown[] = [];
    return { getTracks: () => tracks, addTrack: (t: unknown) => void tracks.push(t) };
  };

  /** A session over a transport that offers the track (`video`), up to the channel's open. */
  async function joinOver(video: boolean) {
    const got: Array<{ hevc: boolean; track: unknown; audio?: boolean }> = [];
    const c = new JoinClient({
      url: "ws://127.0.0.1:8787/ws",
      invite: KEY,
      name: "Ben",
      readPad: () => ({ ...IDLE_PAD }),
      onStage: () => {},
      onCodec: (hevc, track, audio) => got.push({ hevc, track, ...(track ? { audio } : {}) }),
      storage: new MemStorage(),
      WebSocketImpl: transport(video),
      now: () => Date.now(),
      raf: () => 0,
      cancelRaf: () => {},
    });
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    const hub = FakeHub.all[0];
    hub.open();
    hub.say({ t: "joined", gid: "G" });
    await vi.advanceTimersByTimeAsync(0);
    const pc = FakePC.all[0];
    hub.say({ t: "signal", from: "host", data: answer() });
    await vi.advanceTimersByTimeAsync(0);
    return { c, pc, dc: pc.channel!, got };
  }

  it("offers a receive-only video section, and a newer engine's track plays it", async () => {
    const { c, pc, dc, got } = await joinOver(true);
    // The picture's section, and the sound's beside it (#720).
    expect(pc.transceivers.map((t) => [t.kind, t.init])).toEqual([
      ["video", { direction: "recvonly" }],
      ["audio", { direction: "recvonly" }],
    ]);
    // The answer's track: the browser's stream and receiver.
    const stream = fakeStream();
    const receiver = { getStats: async () => new Map() };
    const video = { kind: "video" };
    pc.ontrack?.({ streams: [stream], track: video, receiver });
    dc.open();
    dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false, track: true }));
    expect(got).toEqual([{ hevc: false, track: { stream, receiver }, audio: false }]);
    expect(stream.getTracks()).toEqual([video]);
    c.stop();
  });

  it("plays the sound from its audio track when the engine sends it there, in the picture's stream", async () => {
    const { c, pc, dc, got } = await joinOver(true);
    const stream = fakeStream();
    const receiver = { getStats: async () => new Map() };
    const sound = { getStats: async () => new Map() };
    const video = { kind: "video" };
    const audio = { kind: "audio" };
    pc.ontrack?.({ streams: [stream], track: video, receiver });
    // Its own stream id: still the one stream (one <video> plays both, in sync).
    pc.ontrack?.({ streams: [fakeStream()], track: audio, receiver: sound });
    dc.open();
    dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false, track: true, audio: true }));
    expect(got).toEqual([{ hevc: false, track: { stream, receiver, audio: sound }, audio: true }]);
    expect(stream.getTracks()).toEqual([video, audio]);
    c.stop();
  });

  it("an older engine (no `track` in joined) keeps the pictures on the channel, track or not", async () => {
    const { c, pc, dc, got } = await joinOver(true);
    // An older engine still answers the video section (str0m takes it) but never sends on it.
    pc.ontrack?.({ streams: [fakeStream()], track: { kind: "video" }, receiver: {} });
    dc.open();
    dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false }));
    expect(got).toEqual([{ hevc: false, track: null }]);
    c.stop();
  });

  it("an engine that says `track` with no track here (none answered) gets the channel's", async () => {
    const { c, dc, got } = await joinOver(true);
    dc.open();
    dc.recv(JSON.stringify({ stage: "joined", player: 2, token: "T", hevc: false, track: true }));
    expect(got).toEqual([{ hevc: false, track: null }]);
    c.stop();
  });

  it("the phone link's transport (no `video`) offers no track, as before", async () => {
    const { c, pc } = await joinOver(false);
    expect(pc.transceivers).toEqual([]);
    c.stop();
  });
});

// ── Why no direct path was found (lib/room/netWhy) ──────────────────────────────────────────────

describe("a connection that could not be made says why", () => {
  let stages: JoinStage[];
  beforeEach(() => {
    vi.useFakeTimers();
    resetPrejoin();
    FakeHub.all = [];
    FakePC.all = [];
    stages = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const HOST_SDP = (fp = FP) =>
    `v=0\r\na=fingerprint:sha-256 ${fp}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 2130706431 192.168.1.10 5000 typ host\r\na=candidate:2 1 udp 1694498815 203.0.113.5 40000 typ srflx raddr 192.168.1.10 rport 5000\r\n`;
  const MDNS = "candidate:1 1 udp 2113937151 0f1e2d3c-aaaa-bbbb-cccc-000000000001.local 50000 typ host";
  const SRFLX = "candidate:2 1 udp 1677729535 198.51.100.4 51234 typ srflx raddr 0.0.0.0 rport 0";

  async function failed(o: { mine: string[]; hostNet?: string; myNet?: "open" | "moderate" | "strict" | "unknown"; logs?: string[] }) {
    const T = rtcTransport(INV, {
      WebSocketImpl: FakeHub as unknown as typeof WebSocket,
      PeerConnection: FakePC as unknown as typeof RTCPeerConnection,
      ...(o.myNet ? { myNet: () => o.myNet! } : {}),
      log: (m) => o.logs?.push(m),
    });
    const c = new JoinClient({
      url: "ws://127.0.0.1:8787/ws",
      invite: KEY,
      name: "Ben",
      readPad: () => ({ ...IDLE_PAD }),
      onStage: (s) => stages.push(s),
      storage: null,
      WebSocketImpl: T,
      now: () => Date.now(),
      raf: () => 0,
      cancelRaf: () => {},
    });
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    const hub = FakeHub.all[FakeHub.all.length - 1];
    hub.open();
    hub.say({ t: "joined", gid: "G" });
    await vi.advanceTimersByTimeAsync(0);
    const pc = FakePC.all[FakePC.all.length - 1];
    for (const candidate of o.mine) pc.onicecandidate?.({ candidate: { candidate, sdpMid: "0" } });
    hub.say({ t: "signal", from: "host", data: { type: "answer", sdp: HOST_SDP(), ...(o.hostNet ? { net: o.hostNet } : {}) } });
    await vi.advanceTimersByTimeAsync(ICE_TIMEOUT_MS + 100);
    const end = stages[stages.length - 1];
    c.stop();
    return { end, hub };
  }

  it("this network gave no outside address: it blocks UDP", async () => {
    const { end } = await failed({ mine: [MDNS] });
    expect(end).toEqual({ kind: "ended", why: "nd_guest_udp" });
  });

  it("both routers strict (the app knows its own; the host says its own in the answer)", async () => {
    const logs: string[] = [];
    const { end, hub } = await failed({ mine: [MDNS, SRFLX], hostNet: "s", myNet: "strict", logs });
    expect(end).toEqual({ kind: "ended", why: "nd_both_strict" });
    // The app's offer told the host its own word.
    expect((hub.signals("offer")[0].data as { net?: string }).net).toBe("s");
    // The log has kinds and words for a bug report, and no address.
    const line = logs.find((l) => l.startsWith("no direct path"))!;
    expect(line).toContain("both_strict");
    expect(line).toContain("stun4:1 hidden:1");
    expect(line).not.toMatch(/203\.0\.113|198\.51\.100|192\.168/);
  });

  it("a host with an open port that nothing reached: its computer's firewall", async () => {
    const { end } = await failed({ mine: [MDNS, SRFLX], hostNet: "o" });
    expect(end).toEqual({ kind: "ended", why: "nd_host_firewall" });
  });

  it("a strict host and a browser that can't know its own router: the host's router", async () => {
    const { end, hub } = await failed({ mine: [MDNS, SRFLX], hostNet: "s" });
    expect(end).toEqual({ kind: "ended", why: "nd_host_strict" });
    // A browser has no word of its own to send.
    expect(hub.signals("offer")[0].data).toEqual({ type: "offer", sdp: "v=0\r\nOFFER\r\n" });
  });

  it("nothing known of either router (an older host's answer): the general message, as before", async () => {
    const { end } = await failed({ mine: [MDNS, SRFLX] });
    expect(end).toEqual({ kind: "ended", why: "no_direct" });
  });

  it("each reason has its own words for the guest, with what to do", () => {
    const tr = ((_key: string, vars?: Record<string, string | number> | string, fallback?: string) => {
      const text = typeof vars === "string" ? vars : (fallback ?? _key);
      const v = typeof vars === "object" ? vars : {};
      return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? String(v[k]) : m));
    }) as Parameters<typeof endText>[0];
    const say = (why: string) => endText(tr, { kind: "ended", why } as Parameters<typeof endText>[1], "Ann");
    expect(say("nd_guest_udp")).toContain("This network blocks");
    expect(say("nd_host_udp")).toContain("Ann's network blocks");
    expect(say("nd_both_strict")).toContain("both strict");
    expect(say("nd_both_strict")).toContain("Tailscale");
    expect(say("nd_host_firewall")).toContain("firewall");
    expect(say("nd_guest_firewall")).toContain("this device");
    expect(say("nd_host_strict")).toContain("Ann's router is strict");
    expect(say("nd_guest_strict")).toContain("Your router is strict");
    const all = ["nd_guest_udp", "nd_host_udp", "nd_both_strict", "nd_host_firewall", "nd_guest_firewall", "nd_host_strict", "nd_guest_strict"].map(say);
    expect(new Set(all).size).toBe(7);
    expect(all.every((t) => t.length > 20 && t !== say("no_direct"))).toBe(true);
  });
});
