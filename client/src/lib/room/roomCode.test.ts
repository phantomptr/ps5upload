import { describe, expect, it } from "vitest";

import { b64url, fromB64url, knockPlan, readKnockReply, seal } from "./knock";
import { findRoom, readFind, roomCodeKey, roomCodeOf } from "./roomCode";
import { parseRoomFragment, roomFragment } from "../../join/roomFragment";
import { parseJoinLink } from "../joinProtocol";

const LOBBY = "AbCdEfGhIjKlMnOpQrSt12";
const PK = `B${"A".repeat(86)}`;

/** A fetch that answers from a table of url → [status, body text]. */
function fakeFetch(table: Record<string, [number, string]>, seen: string[] = []): typeof fetch {
  return (async (url: string) => {
    seen.push(url);
    const hit = Object.entries(table).find(([u]) => url.startsWith(u));
    if (!hit) throw new TypeError("network");
    const [status, body] = hit[1];
    return new Response(body, { status, headers: status === 429 ? { "retry-after": "30" } : {} });
  }) as unknown as typeof fetch;
}

describe("room codes", () => {
  it("normalises what people type and refuses what can't be a code", () => {
    expect(roomCodeOf("K7P2Q9")).toBe("K7P2Q9");
    expect(roomCodeOf("k7p2q9")).toBe("K7P2Q9");
    expect(roomCodeOf(" k7p 2q9 ")).toBe("K7P2Q9");
    expect(roomCodeOf("K7P-2Q9")).toBe("K7P2Q9");
    expect(roomCodeOf("k7p - 2q9")).toBe("K7P2Q9");
    // Characters no code has (0, O, 1, I, L), other lengths, links.
    expect(roomCodeOf("K0P2Q9")).toBeNull();
    expect(roomCodeOf("KOP2Q9")).toBeNull();
    expect(roomCodeOf("K1P2Q9")).toBeNull();
    expect(roomCodeOf("KIP2Q9")).toBeNull();
    expect(roomCodeOf("KLP2Q9")).toBeNull();
    expect(roomCodeOf("K7P2Q")).toBeNull();
    expect(roomCodeOf("K7P2Q9X")).toBeNull();
    expect(roomCodeOf("")).toBeNull();
    expect(roomCodeOf("K7P_2Q9")).toBeNull();
    expect(roomCodeOf("http://192.168.1.20:19113/join#i=abc")).toBeNull();
    expect(roomCodeOf("a.b/c9")).toBeNull();
  });

  it("fingerprints a code as the hub and the host engine do", async () => {
    // python3: base64url(sha256(b"ps5upload-room-code/1:K7P2Q9")[:16]), no padding.
    expect(await roomCodeKey("K7P2Q9")).toBe("zNloswNOxe18IJVZbc6l3Q");
    // Typed any way, the same fingerprint.
    expect(await roomCodeKey("k7p-2q9")).toBe("zNloswNOxe18IJVZbc6l3Q");
    expect((await roomCodeKey("ABCDEF"))!.length).toBe(22);
    expect(await roomCodeKey("not a code")).toBeNull();
    expect(await roomCodeKey("K7P2Q9", {} as Crypto)).toBeNull();
  });

  it("reads the hub's answers", () => {
    const found = readFind(200, { room: LOBBY, listed: false, locked: false, slots: [1, 4], pw: true, proto: 2, pk: PK, caps: ["knock"] });
    expect(found).toMatchObject({ kind: "found", room: { lobby: LOBBY, pw: true, pk: PK, inRoom: 1, size: 4, listed: false } });
    expect(readFind(200, { room: "bad id", pw: false })).toEqual({ kind: "unreachable" });
    expect(readFind(404, { why: "no_room" })).toEqual({ kind: "none" });
    // An older hub: the route itself is missing (no JSON, or not the hub's word).
    expect(readFind(404, null)).toEqual({ kind: "old_hub" });
    expect(readFind(404, { error: "not found" })).toEqual({ kind: "old_hub" });
    // Rooms switched off: looked for as before codes.
    expect(readFind(200, { off: true })).toEqual({ kind: "old_hub" });
    expect(readFind(429, { why: "rate_limited", retry_s: 42 })).toEqual({ kind: "busy", retryS: 42 });
    expect(readFind(500, null)).toEqual({ kind: "unreachable" });
  });

  it("asks the hub once with the fingerprint, and reads each kind of answer", async () => {
    const hub = { base: "https://hub.example", viaEngine: false };
    const seen: string[] = [];
    const ok = JSON.stringify({ room: LOBBY, slots: [0, 4], pw: false, proto: 2, pk: PK });
    expect(await findRoom(hub, "k7p-2q9", { fetchImpl: fakeFetch({ "https://hub.example/rooms/find": [200, ok] }, seen) })).toMatchObject({
      kind: "found",
      room: { lobby: LOBBY },
    });
    expect(seen).toEqual(["https://hub.example/rooms/find?k=zNloswNOxe18IJVZbc6l3Q"]);
    const noRoom = fakeFetch({ "https://hub.example/rooms/find": [404, '{"why":"no_room"}'] });
    expect(await findRoom(hub, "K7P2Q9", { fetchImpl: noRoom })).toEqual({ kind: "none" });
    const old = fakeFetch({ "https://hub.example/rooms/find": [404, "Not Found"] });
    expect(await findRoom(hub, "K7P2Q9", { fetchImpl: old })).toEqual({ kind: "old_hub" });
    // A 429 is said ("Too many wrong codes"), not quietly waited out.
    const many: string[] = [];
    const limited = fakeFetch({ "https://hub.example/rooms/find": [429, '{"why":"rate_limited","retry_s":30}'] }, many);
    const r = await findRoom(hub, "K7P2Q9", { fetchImpl: limited, random: () => 0 });
    expect(r).toEqual({ kind: "busy", retryS: 30 });
    expect(many.length).toBe(1);
    expect(await findRoom(hub, "K7P2Q9", { fetchImpl: fakeFetch({}) })).toEqual({ kind: "unreachable" });
  });

  it("goes through the engine, and to the hub itself when the engine is older", async () => {
    const hub = { base: "https://hub.example", viaEngine: false };
    const engine = { base: "http://127.0.0.1:19113", viaEngine: true, fallback: hub };
    const seen: string[] = [];
    const f = fakeFetch(
      {
        "http://127.0.0.1:19113/api/join/rooms/find": [404, ""],
        "https://hub.example/rooms/find": [404, '{"why":"no_room"}'],
      },
      seen,
    );
    expect(await findRoom(engine, "K7P2Q9", { fetchImpl: f })).toEqual({ kind: "none" });
    expect(seen).toEqual(["http://127.0.0.1:19113/api/join/rooms/find?k=zNloswNOxe18IJVZbc6l3Q", "https://hub.example/rooms/find?k=zNloswNOxe18IJVZbc6l3Q"]);
    // A newer engine passing the hub's "no room" on: not asked twice (each miss counts).
    const once: string[] = [];
    const g = fakeFetch({ "http://127.0.0.1:19113/api/join/rooms/find": [404, '{"why":"no_room"}'] }, once);
    expect(await findRoom(engine, "K7P2Q9", { fetchImpl: g })).toEqual({ kind: "none" });
    expect(once.length).toBe(1);
  });

  it("knocks as a code knock with a flag in the clear, the code only sealed with the password", async () => {
    const plan = knockPlan({ via: "rooms", name: "Sam", device: "d1", client: "app", ver: "13.1.10", password: null, pass: null, pk: PK, code: "K7P2Q9" });
    const hello = plan.hello.knock as Record<string, unknown>;
    expect(hello).toMatchObject({ via: "code", code: true, name: "Sam" });
    // Never the code itself in the clear knock (the hub forwards it as is).
    expect(JSON.stringify(plan.hello)).not.toContain("K7P2Q9");
    expect(plan.secret).toEqual({ code: "K7P2Q9" });
    // A friend pass does not turn a code knock into Play again.
    const withPass = knockPlan({ via: "friends", name: "Sam", device: "d1", client: "app", ver: "13.1.10", password: null, pass: "p-1", pk: PK, code: "K7P2Q9" });
    expect(withPass.hello.knock).toMatchObject({ via: "code", code: true });
    expect(JSON.stringify(withPass.hello)).not.toContain("K7P2Q9");
    const withPw = knockPlan({ via: "rooms", name: "Sam", device: "d1", client: "app", ver: "13.1.10", password: "hunter22", pass: null, pk: PK, code: "K7P2Q9" });
    expect(withPw.secret).toEqual({ pw: "hunter22", code: "K7P2Q9" });
    // A knock on a room not found by code: no flag, nothing more sealed than before.
    const plain = knockPlan({ via: "rooms", name: "Sam", device: "d1", client: "app", ver: "13.1.10", password: null, pass: null, pk: PK });
    expect(plain.hello.knock).toMatchObject({ via: "rooms" });
    expect((plain.hello.knock as Record<string, unknown>).code).toBeUndefined();
    expect(plain.secret).toBeNull();

    // The sealed plaintext, opened as the host engine does (room.test.ts has the format).
    const subtle = globalThis.crypto.subtle;
    const room = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const pk = b64url(new Uint8Array(await subtle.exportKey("raw", room.publicKey)));
    const challenge = new Uint8Array(16).fill(7);
    const open = async (blob: string) => {
      const raw = fromB64url(blob)!;
      const eph = await subtle.importKey("raw", raw.slice(1, 66), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const shared = await subtle.deriveBits({ name: "ECDH", public: eph }, room.privateKey, 256);
      const hk = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
      const info = new TextEncoder().encode("ps5upload room knock v1");
      const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: challenge, info }, hk, { name: "AES-GCM", length: 128 }, false, ["decrypt"]);
      return JSON.parse(new TextDecoder().decode(await subtle.decrypt({ name: "AES-GCM", iv: raw.slice(66, 78) }, key, raw.slice(78))));
    };
    expect(await open((await seal(pk, "g1", challenge, plan.secret!))!)).toEqual({ secret: "", gid: "g1", challenge: b64url(challenge), code: "K7P2Q9" });
    expect(await open((await seal(pk, "g1", challenge, withPw.secret!))!)).toEqual({ secret: "hunter22", gid: "g1", challenge: b64url(challenge), code: "K7P2Q9" });
  });

  it("reads a wrong code and the host's own ways", () => {
    expect(readKnockReply({ knock: "no", why: "code" })).toMatchObject({ kind: "no", why: "code" });
    expect(readKnockReply({ knock: "ok", token: "T", lan: "192.168.1.20:19113", ts: "100.101.102.103:19113" })).toEqual({
      kind: "ok",
      token: "T",
      lobby: null,
      lan: "192.168.1.20:19113",
      ts: "100.101.102.103:19113",
    });
    expect(readKnockReply({ knock: "ok", lan: "http://x/y", ts: 5 })).toMatchObject({ lan: null, ts: null });
  });

  it("carries the code in a room link to the join page and the app", () => {
    const frag = roomFragment({ lobby: LOBBY, hub: "hub.example", host: null, tag: "", pw: true, via: "rooms", code: "K7P2Q9" });
    expect(parseRoomFragment(frag)).toMatchObject({ lobby: LOBBY, pw: true, code: "K7P2Q9" });
    expect(parseRoomFragment(`#lobby=${LOBBY}&hub=hub.example&code=nope!`)?.code).toBeUndefined();
    expect(parseJoinLink(`https://site.example/join/${frag}`)?.room).toMatchObject({ lobby: LOBBY, code: "K7P2Q9" });
  });
});
