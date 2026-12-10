import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parsePs5Fragment, type Ps5Target } from "../lib/joinProtocol";
import { b64url, fromB64url } from "../lib/room/knock";
import {
  canWatchOnPs5,
  consoleCodeKey,
  consoleCodeOf,
  findConsole,
  freshInvite,
  readConsoleFind,
  sealHandoff,
  sendByConsoleCode,
  SITE_HUB_SOURCE,
  freshTarget,
  hubAllowed,
  INVITE_FRESH_MS,
  INVITE_KEY,
  saveInvite,
  saveTarget,
  sendCodeToPs5,
  sendToPs5,
  TARGET_FRESH_MS,
  TARGET_KEY,
} from "./ps5Handoff";

const ROOM = "A".repeat(21) + "h";
const NONCE = "n0nce-AB_9";
const KEY = "0f".repeat(16);
const FP = Array.from({ length: 32 }, () => "AB").join(":");
const NET_LINK = `https://ps5upload.phantomptr.com/join/#room=${"r".repeat(22)}&k=${KEY}&fp=${FP}&hub=hub.example.net&n=Alex`;
const LAN_LINK = `http://192.168.1.10:18800/join#i=${KEY}&n=Sam`;
const ROOM_LINK = `https://ps5upload.phantomptr.com/join/#lobby=${"L".repeat(22)}&hub=hub.example.net&via=rooms&n=Alex&tag=1A2B&pw=1`;
const TARGET: Ps5Target = { room: ROOM, t: NONCE, hub: "hub.phantomptr.com" };

describe("the QR code on PS5Upload Play's screen", () => {
  it("reads the room, the nonce and the hub", () => {
    expect(parsePs5Fragment(`#ps5=${ROOM}&t=${NONCE}&hub=hub.phantomptr.com`)).toEqual(TARGET);
    expect(parsePs5Fragment(`ps5=${ROOM}&t=${NONCE}&hub=[::1]:8443`)?.hub).toBe("[::1]:8443");
    expect(parsePs5Fragment(`#ps5=${ROOM}&t=${"x".repeat(32)}&hub=localhost:8080`)?.t).toHaveLength(32);
  });

  it("refuses anything else", () => {
    for (const bad of [
      "",
      `#ps5=${ROOM}&t=${NONCE}`,
      `#ps5=${ROOM.slice(1)}&t=${NONCE}&hub=hub.phantomptr.com`,
      `#ps5=${ROOM}x&t=${NONCE}&hub=hub.phantomptr.com`,
      `#ps5=${ROOM}&t=short&hub=hub.phantomptr.com`,
      `#ps5=${ROOM}&t=${"x".repeat(33)}&hub=hub.phantomptr.com`,
      `#ps5=${ROOM}&t=${NONCE}&hub=evil.com/path`,
      `#ps5=${ROOM}&t=${NONCE}&hub=user@evil.com`,
      `#ps5=${ROOM}&t=${NONCE}&hub=https://evil.com`,
      `#room=${ROOM}&t=${NONCE}&hub=hub.phantomptr.com`,
    ]) {
      expect(parsePs5Fragment(bad), bad).toBeNull();
    }
  });
});

describe("what the phone remembers", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a scanned PS5 for 30 minutes, with its key", () => {
    expect(TARGET_FRESH_MS).toBe(30 * 60_000);
    saveTarget({ ...TARGET, k: "B".repeat(87) }, 1_000);
    expect(freshTarget(2_000)).toEqual({ ...TARGET, k: "B".repeat(87) });
    saveTarget(TARGET, 1_000);
    expect(JSON.parse(store.get(TARGET_KEY)!)).toEqual({ ...TARGET, at: 1_000 });
    expect(freshTarget(1_000 + TARGET_FRESH_MS - 1)).toEqual(TARGET);
    expect(freshTarget(1_000 + TARGET_FRESH_MS)).toBeNull();
    // A clock that went back, or a stored value that isn't one.
    expect(freshTarget(500)).toBeNull();
    store.set(TARGET_KEY, JSON.stringify({ room: "x", t: NONCE, hub: "hub.phantomptr.com", at: 1_000 }));
    expect(freshTarget(2_000)).toBeNull();
    store.set(TARGET_KEY, "{not json");
    expect(freshTarget(2_000)).toBeNull();
  });

  it("an invite opened on this phone for 30 minutes, with the host's name", () => {
    expect(saveInvite(NET_LINK, 1_000)).toEqual({ link: NET_LINK, name: "Alex" });
    expect(freshInvite(1_000 + INVITE_FRESH_MS - 1)).toEqual({ link: NET_LINK, name: "Alex" });
    expect(freshInvite(1_000 + INVITE_FRESH_MS)).toBeNull();
    expect(saveInvite(LAN_LINK, 5)?.name).toBe("Sam");
    expect(saveInvite("https://example.com/", 6)).toBeNull();
    expect(freshInvite(10)?.link).toBe(LAN_LINK);
    store.set(INVITE_KEY, JSON.stringify({ link: "javascript:alert(1)", at: 10 }));
    expect(freshInvite(10)).toBeNull();
  });

  it("a Play Room from the Rooms page too (no key: Play knocks on its lobby)", () => {
    expect(saveInvite(ROOM_LINK, 1_000)).toEqual({ link: ROOM_LINK, name: "Alex" });
    expect(freshInvite(2_000)).toEqual({ link: ROOM_LINK, name: "Alex" });
    // A link that is neither an invite nor a room is not kept (the last one stays).
    expect(saveInvite("https://ps5upload.phantomptr.com/join/#lobby=short&hub=hub.phantomptr.com", 3_000)).toBeNull();
    expect(freshInvite(3_000)?.link).toBe(ROOM_LINK);
  });

  it("works without storage", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    saveTarget(TARGET);
    expect(freshTarget()).toBeNull();
    expect(saveInvite(LAN_LINK)).toEqual({ link: LAN_LINK, name: "Sam" });
    expect(freshInvite()).toBeNull();
  });
});

describe("which hub a QR code may name", () => {
  it("the default hub, or the invite's own", () => {
    expect(hubAllowed(TARGET, LAN_LINK)).toBe(true);
    expect(hubAllowed({ ...TARGET, hub: "HUB.phantomptr.com" }, LAN_LINK)).toBe(true);
    expect(hubAllowed({ ...TARGET, hub: "hub.example.net" }, NET_LINK)).toBe(true);
    expect(hubAllowed({ ...TARGET, hub: "hub.example.net" }, LAN_LINK)).toBe(false);
    expect(hubAllowed({ ...TARGET, hub: "evil.example" }, NET_LINK)).toBe(false);
    // A room's own hub, as an invite's.
    expect(hubAllowed({ ...TARGET, hub: "hub.example.net" }, ROOM_LINK)).toBe(true);
    expect(hubAllowed({ ...TARGET, hub: "evil.example" }, ROOM_LINK)).toBe(false);
    expect(hubAllowed({ ...TARGET, hub: "hub.phantomptr.com:8443" }, LAN_LINK)).toBe(false);
    // The official hub's other name is the official hub; look-alikes are not.
    expect(hubAllowed({ ...TARGET, hub: "ps5hub.phantomptr.com" }, LAN_LINK)).toBe(true);
    expect(hubAllowed({ ...TARGET, hub: "PS5HUB.phantomptr.com" }, NET_LINK)).toBe(true);
    expect(hubAllowed({ ...TARGET, hub: "ps5hub.phantomptr.com.evil.example" }, LAN_LINK)).toBe(false);
    expect(hubAllowed({ ...TARGET, hub: "hub.phantomptr.com.evil.example" }, LAN_LINK)).toBe(false);
    expect(hubAllowed({ ...TARGET, hub: "x.ps5hub.phantomptr.com" }, LAN_LINK)).toBe(false);
  });
});

/** A WebSocket stand-in: records what is sent, the test plays the hub. */
class FakeWs {
  static last: FakeWs | null = null;
  static made: string[] = [];
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWs.last = this;
    FakeWs.made.push(url);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  hub(m: unknown) {
    this.onmessage?.({ data: typeof m === "string" ? m : JSON.stringify(m) });
  }
}

const WS = FakeWs as unknown as typeof WebSocket;

describe("sending the invite to the PS5", () => {
  beforeEach(() => {
    FakeWs.last = null;
    FakeWs.made = [];
  });
  afterEach(() => vi.useRealTimers());

  it("joins the room, signals the link with the TV's nonce, and leaves on the app's yes", async () => {
    const done = sendToPs5(TARGET, { link: NET_LINK, name: "Alex" }, { WebSocketImpl: WS });
    const ws = FakeWs.last!;
    expect(ws.url).toBe("wss://hub.phantomptr.com/ws");
    ws.open();
    expect(ws.sent).toEqual([{ v: 1, t: "join", room: ROOM }]);
    ws.hub({ t: "joined", gid: "g".repeat(12) });
    expect(ws.sent[1]).toEqual({ v: 1, t: "signal", to: "host", data: { invite: { link: NET_LINK, name: "Alex", t: NONCE } } });
    // Something else from the app first: not the answer.
    ws.hub({ t: "signal", from: "host", data: { hello: 1 } });
    ws.hub("not json");
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");
    expect(ws.sent[2]).toEqual({ t: "leave" });
    expect(ws.sent).toHaveLength(3);
    expect(ws.closed).toBe(true);
  });

  it("leaves the name out when the link has none", async () => {
    const done = sendToPs5(TARGET, { link: LAN_LINK, name: null }, { WebSocketImpl: WS });
    const ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect(ws.sent[1]).toEqual({ v: 1, t: "signal", to: "host", data: { invite: { link: LAN_LINK, t: NONCE } } });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: false, why: "route" } });
    await expect(done).resolves.toBe("refused");
  });

  it('"Watch on my PS5" adds role viewer; Play sends no role (a player, for every app version)', async () => {
    const watchLink = `${ROOM_LINK}&watch=1`;
    let done = sendToPs5(TARGET, { link: watchLink, name: "Alex" }, { WebSocketImpl: WS, role: "viewer" });
    let ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect(ws.sent[1]).toEqual({ v: 1, t: "signal", to: "host", data: { invite: { link: watchLink, name: "Alex", t: NONCE, role: "viewer" } } });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");
    done = sendToPs5(TARGET, { link: watchLink, name: "Alex" }, { WebSocketImpl: WS });
    ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect((ws.sent[1] as { data: { invite: object } }).data.invite).not.toHaveProperty("role");
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");
  });

  it("an expired code, and a hub that goes away", async () => {
    let done = sendToPs5(TARGET, { link: LAN_LINK, name: null }, { WebSocketImpl: WS });
    FakeWs.last!.open();
    FakeWs.last!.hub({ t: "error", why: "no_room" });
    await expect(done).resolves.toBe("expired");

    done = sendToPs5(TARGET, { link: LAN_LINK, name: null }, { WebSocketImpl: WS });
    FakeWs.last!.open();
    FakeWs.last!.hub({ t: "error", why: "rate_limited" });
    await expect(done).resolves.toBe("unreachable");

    done = sendToPs5(TARGET, { link: LAN_LINK, name: null }, { WebSocketImpl: WS });
    FakeWs.last!.onclose?.();
    await expect(done).resolves.toBe("unreachable");
  });

  it("gives up after the wait when the app says nothing", async () => {
    vi.useFakeTimers();
    const done = sendToPs5(TARGET, { link: LAN_LINK, name: null }, { WebSocketImpl: WS, answerMs: 10_000 });
    const ws = FakeWs.last!;
    ws.open();
    await vi.advanceTimersByTimeAsync(9_000);
    ws.hub({ t: "joined", gid: "g" });
    // The wait starts again for the app's answer.
    await vi.advanceTimersByTimeAsync(9_000);
    ws.hub({ t: "signal", from: "host", data: {} });
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(done).resolves.toBe("unreachable");
    expect(ws.sent[ws.sent.length - 1]).toEqual({ t: "leave" });
  });

  it("never opens a socket to a hub the QR code may not name, or with no PS5", async () => {
    await expect(sendToPs5({ ...TARGET, hub: "evil.example" }, { link: LAN_LINK, name: null }, { WebSocketImpl: WS })).resolves.toBe("hint");
    await expect(sendToPs5(null, { link: LAN_LINK, name: null }, { WebSocketImpl: WS })).resolves.toBe("hint");
    expect(FakeWs.made).toEqual([]);
  });
});

describe('"Watch on my PS5"', () => {
  it("only for a Play Room whose card said it takes viewers", () => {
    expect(canWatchOnPs5(`${ROOM_LINK}&watch=1`)).toBe(true);
    expect(canWatchOnPs5(`${ROOM_LINK}&watch=2`)).toBe(true);
    expect(canWatchOnPs5(` ${ROOM_LINK}&watch=1 `)).toBe(true);
    expect(canWatchOnPs5(ROOM_LINK)).toBe(false);
    expect(canWatchOnPs5(`${ROOM_LINK}&watch=7`)).toBe(false);
    // an invite says nothing about viewers
    expect(canWatchOnPs5(`${NET_LINK}&watch=1`)).toBe(false);
    expect(canWatchOnPs5(`${LAN_LINK}&watch=1`)).toBe(false);
    expect(canWatchOnPs5("not a link")).toBe(false);
  });
});

describe("sending a room code to the PS5", () => {
  beforeEach(() => {
    FakeWs.last = null;
    FakeWs.made = [];
  });

  it("signals the code (no dash) with the TV's nonce, the password only when typed", async () => {
    let done = sendCodeToPs5(TARGET, " k7m-2qx ", "", { WebSocketImpl: WS });
    let ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect(ws.sent[1]).toEqual({ v: 1, t: "signal", to: "host", data: { code: { code: "K7M2QX", t: NONCE } } });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");

    done = sendCodeToPs5(TARGET, "K7M2QX", "pa ss", { WebSocketImpl: WS });
    ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect(ws.sent[1]).toEqual({ v: 1, t: "signal", to: "host", data: { code: { code: "K7M2QX", password: "pa ss", t: NONCE } } });
    // An app from before codes can't read it: update the app.
    ws.hub({ t: "signal", from: "host", data: { invite_ok: false, why: "link" } });
    await expect(done).resolves.toBe("update");

    done = sendCodeToPs5(TARGET, "K7M2QX", "", { WebSocketImpl: WS });
    ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: false, why: "busy" } });
    await expect(done).resolves.toBe("not_open");
  });

  it("only to the default hub, and only a real code", async () => {
    await expect(sendCodeToPs5({ ...TARGET, hub: "hub.example.net" }, "K7M2QX", "", { WebSocketImpl: WS })).resolves.toBe("hint");
    // A hub the page trusts by itself (#1166) is not one a QR code names for it.
    await expect(sendCodeToPs5({ ...TARGET, hub: "evil.example" }, "K7M2QX", "", { WebSocketImpl: WS, trusted: "hub.example.net" })).resolves.toBe("hint");
    await expect(sendCodeToPs5({ ...TARGET, hub: "ps5hub.phantomptr.com.evil.example" }, "K7M2QX", "", { WebSocketImpl: WS })).resolves.toBe("hint");
    await expect(sendCodeToPs5(TARGET, "K7M2Q", "", { WebSocketImpl: WS })).resolves.toBe("hint");
    await expect(sendCodeToPs5(null, "K7M2QX", "", { WebSocketImpl: WS })).resolves.toBe("hint");
    expect(FakeWs.made).toEqual([]);
  });

  it("an invite the app can't read is still just refused (not an update)", async () => {
    const done = sendToPs5(TARGET, { link: LAN_LINK, name: null }, { WebSocketImpl: WS });
    const ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: false, why: "link" } });
    await expect(done).resolves.toBe("refused");
  });
});

// ---- the console's code and the sealed hand-off (13.1.13) ------------------------------------

/** Opens a sealed hand-off as PS5Upload Play does (seal.cpp open_handoff), with the console's
 *  private key. */
async function openSealed(blob: string, room: string, sk: CryptoKey): Promise<unknown> {
  const raw = fromB64url(blob)!;
  expect(raw[0]).toBe(1);
  const subtle = globalThis.crypto.subtle;
  const eph = await subtle.importKey("raw", raw.slice(1, 66), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: eph }, sk, 256);
  const hk = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const aes = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(room), info: new TextEncoder().encode("ps5upload play handoff v1") },
    hk,
    { name: "AES-GCM", length: 128 },
    false,
    ["decrypt"],
  );
  const plain = await subtle.decrypt({ name: "AES-GCM", iv: raw.slice(66, 78) }, aes, raw.slice(78));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function consoleKey(): Promise<{ pk: string; sk: CryptoKey }> {
  const kp = (await globalThis.crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  return { pk: b64url(new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", kp.publicKey))), sk: kp.privateKey };
}

const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 1));
};

describe("the console's code", () => {
  it("reads as a room code does, and its fingerprint is PS5Upload Play's", async () => {
    expect(consoleCodeOf("7km 29p")).toBe("7KM29P");
    expect(consoleCodeOf("7KM-29P")).toBe("7KM29P");
    expect(consoleCodeOf("7KM-29")).toBeNull();
    expect(consoleCodeOf("0KM29P")).toBeNull();
    // The same vector as apps/play's test (invite::console_code_key).
    expect(await consoleCodeKey("7km-29p")).toBe("ao25WCUFi40DNwhIhiTpDg");
    expect(await consoleCodeKey("nope")).toBeNull();
  });

  it("reads the hub's answer: only a room and a key, never more", () => {
    const pk = "B".repeat(87);
    expect(readConsoleFind(200, { room: ROOM, pk }, "hub.phantomptr.com")).toEqual({ kind: "found", target: { room: ROOM, t: "", hub: "hub.phantomptr.com", k: pk } });
    expect(readConsoleFind(200, { room: "x", pk }, "h").kind).toBe("unreachable");
    expect(readConsoleFind(200, { room: ROOM }, "h").kind).toBe("unreachable");
    expect(readConsoleFind(404, { why: "no_console" }, "h").kind).toBe("none");
    // A hub from before console codes: its own 404.
    expect(readConsoleFind(404, null, "h").kind).toBe("unreachable");
    expect(readConsoleFind(429, { why: "rate_limited", retry_s: 40 }, "h").kind).toBe("busy");
  });

  it("asks the hub (or the engine's proxy) by the fingerprint only", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (u: string) => {
      asked.push(u);
      return new Response(JSON.stringify({ why: "no_console" }), { status: 404 });
    }) as unknown as typeof fetch;
    expect((await findConsole({ base: "https://hub.phantomptr.com", viaEngine: false }, "hub.phantomptr.com", "7KM29P", { fetchImpl })).kind).toBe("none");
    expect((await findConsole({ base: "http://127.0.0.1:19113", viaEngine: true }, "hub.phantomptr.com", "7KM29P", { fetchImpl })).kind).toBe("none");
    expect(asked).toEqual([
      "https://hub.phantomptr.com/consoles/find?k=ao25WCUFi40DNwhIhiTpDg",
      "http://127.0.0.1:19113/api/join/consoles/find?k=ao25WCUFi40DNwhIhiTpDg",
    ]);
    expect(asked.join()).not.toContain("7KM29P");
  });
});

describe("sending by the console's code", () => {
  beforeEach(() => {
    FakeWs.last = null;
    FakeWs.made = [];
  });

  it("finds the console, seals the invite with the password and the code, and says Sent", async () => {
    const { pk, sk } = await consoleKey();
    const find = vi.fn(async () => ({ kind: "found" as const, target: { room: ROOM, t: "", hub: "hub.phantomptr.com", k: pk } }));
    const done = sendByConsoleCode(SITE_HUB_SOURCE, "hub.phantomptr.com", "7km-29p", { invite: { link: ROOM_LINK, name: "Alex" } }, "secret pw", {
      WebSocketImpl: WS,
      find,
    });
    await until(() => !!FakeWs.last);
    const ws = FakeWs.last!;
    expect(ws.url).toBe("wss://hub.phantomptr.com/ws");
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    const sent = ws.sent[1] as { data: { sealed: string } };
    // The hub sees a blob only: no link, no password, no code.
    expect(Object.keys(sent.data)).toEqual(["sealed"]);
    expect(JSON.stringify(ws.sent)).not.toContain("secret pw");
    expect(JSON.stringify(ws.sent)).not.toContain("7KM29P");
    expect(await openSealed(sent.data.sealed, ROOM, sk)).toEqual({ invite: { link: ROOM_LINK, name: "Alex", password: "secret pw" }, cc: "7KM29P" });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");
    expect(find).toHaveBeenCalledWith(SITE_HUB_SOURCE, "hub.phantomptr.com", "7KM29P");
  });

  it("a room found by its own code goes as that code", async () => {
    const { pk, sk } = await consoleKey();
    const find = async () => ({ kind: "found" as const, target: { room: ROOM, t: "", hub: "hub.phantomptr.com", k: pk } });
    const done = sendByConsoleCode(SITE_HUB_SOURCE, "hub.phantomptr.com", "7KM29P", { roomCode: "K7M2QX" }, "", { WebSocketImpl: WS, find });
    await until(() => !!FakeWs.last);
    const ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect(await openSealed((ws.sent[1] as { data: { sealed: string } }).data.sealed, ROOM, sk)).toEqual({ code: { code: "K7M2QX" }, cc: "7KM29P" });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: false, why: "link" } });
    await expect(done).resolves.toBe("update");
  });

  it("on a self-hosted page, the console and the room code on that page's own hub (#1166)", async () => {
    const { pk, sk } = await consoleKey();
    const src = { base: "https://play.example.com", viaEngine: false };
    const find = vi.fn(async (_s: unknown, hub: string) => ({ kind: "found" as const, target: { room: ROOM, t: "", hub, k: pk } }));
    const done = sendByConsoleCode(src, "play.example.com", "7KM29P", { roomCode: "K7M2QX" }, "", { WebSocketImpl: WS, find });
    await until(() => !!FakeWs.last);
    const ws = FakeWs.last!;
    // Never the public hub: the console's waiting room is on this one, and it finds the code here.
    expect(ws.url).toBe("wss://play.example.com/ws");
    expect(FakeWs.made).toEqual(["wss://play.example.com/ws"]);
    expect(find).toHaveBeenCalledWith(src, "play.example.com", "7KM29P");
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect(await openSealed((ws.sent[1] as { data: { sealed: string } }).data.sealed, ROOM, sk)).toEqual({ code: { code: "K7M2QX" }, cc: "7KM29P" });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");
  });

  it("each way it can go wrong, with its next step", async () => {
    const { pk } = await consoleKey();
    const found = async () => ({ kind: "found" as const, target: { room: ROOM, t: "", hub: "hub.phantomptr.com", k: pk } });
    const inv = { invite: { link: LAN_LINK, name: null } };
    const o = { WebSocketImpl: WS };
    expect(await sendByConsoleCode(SITE_HUB_SOURCE, "h", "bad", inv, "", { ...o, find: found })).toBe("stale");
    expect(await sendByConsoleCode(SITE_HUB_SOURCE, "h", "7KM29P", inv, "", { ...o, find: async () => ({ kind: "none" as const }) })).toBe("stale");
    expect(await sendByConsoleCode(SITE_HUB_SOURCE, "h", "7KM29P", inv, "", { ...o, find: async () => ({ kind: "busy" as const }) })).toBe("busy");
    expect(await sendByConsoleCode(SITE_HUB_SOURCE, "h", "7KM29P", inv, "", { ...o, find: async () => ({ kind: "unreachable" as const }) })).toBe("unreachable");
    const answer = async (m: unknown) => {
      FakeWs.last = null;
      const done = sendByConsoleCode(SITE_HUB_SOURCE, "h", "7KM29P", inv, "", { ...o, find: found });
      await until(() => !!FakeWs.last);
      const ws = FakeWs.last!;
      ws.open();
      ws.hub(m);
      return done;
    };
    // The waiting room closed a moment ago: Play isn't on its home screen.
    expect(await answer({ t: "error", why: "no_room" })).toBe("not_open");
    const said = async (why: string) => {
      FakeWs.last = null;
      const done = sendByConsoleCode(SITE_HUB_SOURCE, "h", "7KM29P", inv, "", { ...o, find: found });
      await until(() => !!FakeWs.last);
      const ws = FakeWs.last!;
      ws.open();
      ws.hub({ t: "joined", gid: "g" });
      ws.hub({ t: "signal", from: "host", data: { invite_ok: false, why } });
      return done;
    };
    expect(await said("code")).toBe("stale");
    expect(await said("sealed")).toBe("stale");
    expect(await said("busy")).toBe("not_open");
    expect(await said("route")).toBe("refused");
  });

  it("the QR code's key seals the hand-off too, with the TV's nonce inside", async () => {
    const { pk, sk } = await consoleKey();
    const done = sendToPs5({ ...TARGET, k: pk }, { link: ROOM_LINK, name: "Alex" }, { WebSocketImpl: WS, password: "pw12" });
    await until(() => !!FakeWs.last);
    const ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    const blob = (ws.sent[1] as { data: { sealed: string } }).data.sealed;
    expect(JSON.stringify(ws.sent)).not.toContain(NONCE);
    expect(await openSealed(blob, ROOM, sk)).toEqual({ invite: { link: ROOM_LINK, name: "Alex", t: NONCE, password: "pw12" } });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");
  });

  it("an older app's QR code (no key): sent as before, and never a password in the clear", async () => {
    const done = sendToPs5(TARGET, { link: ROOM_LINK, name: "Alex" }, { WebSocketImpl: WS, password: "pw12" });
    const ws = FakeWs.last!;
    ws.open();
    ws.hub({ t: "joined", gid: "g" });
    expect(ws.sent[1]).toEqual({ v: 1, t: "signal", to: "host", data: { invite: { link: ROOM_LINK, name: "Alex", t: NONCE } } });
    ws.hub({ t: "signal", from: "host", data: { invite_ok: true } });
    await expect(done).resolves.toBe("ok");
  });

  it("seals nothing without a usable key", async () => {
    expect(await sealHandoff("short", ROOM, {})).toBeNull();
  });
});
