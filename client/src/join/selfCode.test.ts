import { afterEach, describe, expect, it, vi } from "vitest";

import vector from "./selfCode.vector.json";
import {
  SELF_BLOB_LEN,
  canCheckCodes,
  deviceProof,
  deviceWord,
  lastConsole,
  displaySelfCode,
  forgetSelfDevice,
  hostProof,
  loadSelfDevice,
  newDeviceSecret,
  normalizeSelfCode,
  openSelfBlob,
  saveSelfDevice,
  sealSelfBlob,
  selfBlobKey,
  selfDeviceName,
  selfLookupId,
  typedSelfCode,
  setSoftCrypto,
} from "./selfCode";
import { softCrypto } from "./selfSoftCrypto";
import { findSelf, readSelfFind } from "./selfFind";

function memStore() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const hex = (s: string) =>
  new Uint8Array(s.match(/../g)!.map((h) => parseInt(h, 16)));
// A few rounds for the tests that make their own blobs (the vector uses the real count).
const FAST = 1000;

describe("a self-play code as typed", () => {
  it("ignores case, spaces and dashes, and reads O, I and L as 0, 1 and 1", () => {
    expect(normalizeSelfCode(vector.typed)).toBe(vector.code);
    expect(normalizeSelfCode(" k7qxm 2pa9f ")).toBe("K7QXM2PA9F");
    expect(normalizeSelfCode("K7QXM_2PA9F")).toBe("K7QXM2PA9F");
    expect(normalizeSelfCode("o1lI0-00000")).toBe("0111000000");
  });
  it("is exactly 10 characters of the code alphabet", () => {
    expect(normalizeSelfCode("K7QXM2PA9")).toBeNull();
    expect(normalizeSelfCode("K7QXM2PA9FF")).toBeNull();
    // U is not in Crockford base32.
    expect(normalizeSelfCode("K7QXM2PA9U")).toBeNull();
    expect(normalizeSelfCode("K7QXM2PA9!")).toBeNull();
  });
  it("shows in two groups as it is typed", () => {
    expect(typedSelfCode("k7q")).toBe("K7Q");
    expect(typedSelfCode("k7qxm2")).toBe("K7QXM-2");
    expect(typedSelfCode("k7 qx-m2pa9f9999")).toBe("K7QXM-2PA9F");
    expect(typedSelfCode("k7u!")).toBe("K7");
    expect(displaySelfCode("K7QXM2PA9F")).toBe("K7QXM-2PA9F");
  });
});

describe("the shared test vector (made by the engine, join_self.rs)", () => {
  it("gives the same lookup id from the first three characters only", async () => {
    expect(await selfLookupId(vector.code)).toBe(vector.lid);
    expect(await selfLookupId("K7QZZZZZZZ")).toBe(vector.lid);
    expect(await selfLookupId("K7RXM2PA9F")).not.toBe(vector.lid);
  });
  it("opens the engine's blob with the code, and only with it", async () => {
    expect(vector.blob.length).toBe(SELF_BLOB_LEN);
    const key = await selfBlobKey(vector.code, vector.lid, vector.iterations);
    const t = await openSelfBlob(key, vector.lid, vector.blob);
    const plain = JSON.parse(vector.plaintext_json) as Record<string, string>;
    expect(t).toEqual({
      room: plain.r,
      fp: plain.f,
      key: plain.k,
      host: plain.n,
      hub: plain.h,
    });
    const wrong = await selfBlobKey(
      "K7QXM2PA9G",
      vector.lid,
      vector.iterations,
    );
    expect(await openSelfBlob(wrong, vector.lid, vector.blob)).toBeNull();
    // Another lookup id (the additional data) does not open it either.
    expect(await openSelfBlob(key, "AAAAAAAAAAAAAAAA", vector.blob)).toBeNull();
  }, 30_000);
  it("seals the same bytes the engine does", async () => {
    const key = await selfBlobKey(vector.code, vector.lid, vector.iterations);
    expect(
      await sealSelfBlob(
        key,
        vector.lid,
        vector.plaintext_json,
        hex(vector.nonce_hex),
      ),
    ).toBe(vector.blob);
  }, 30_000);
  it("proves a remembered device, and the engine's answer, for one certificate", async () => {
    expect(await deviceProof(vector.device_secret, vector.fp)).toBe(
      vector.device_proof,
    );
    expect(await hostProof(vector.device_secret, vector.fp)).toBe(
      vector.host_proof,
    );
    // Another certificate (someone in the middle) gives other proofs.
    const other = vector.fp.replace(/^AA/, "AB");
    expect(await deviceProof(vector.device_secret, other)).not.toBe(
      vector.device_proof,
    );
    expect(await hostProof(vector.device_secret, other)).not.toBe(
      vector.host_proof,
    );
  });
});

describe("a blob that is not right", () => {
  it("is refused when it is the wrong size, tampered with, or not a ticket", async () => {
    const lid = await selfLookupId("ABCDEFGHJK");
    const key = await selfBlobKey("ABCDEFGHJK", lid, FAST);
    const nonce = new Uint8Array(12);
    const ok = await sealSelfBlob(
      key,
      lid,
      JSON.stringify({
        v: 1,
        r: "A".repeat(21) + "h",
        f: vector.fp,
        k: "x".repeat(22),
        n: "Desk",
        h: "hub.example.com",
      }),
      nonce,
    );
    expect(await openSelfBlob(key, lid, ok)).not.toBeNull();
    expect(await openSelfBlob(key, lid, ok.slice(0, -1))).toBeNull();
    const flipped = (ok[40] === "A" ? "B" : "A") + "";
    expect(
      await openSelfBlob(key, lid, ok.slice(0, 40) + flipped + ok.slice(41)),
    ).toBeNull();
    const badFp = await sealSelfBlob(
      key,
      lid,
      JSON.stringify({
        v: 1,
        r: "A".repeat(22),
        f: "nope",
        k: "x",
        n: "",
        h: "",
      }),
      nonce,
    );
    expect(await openSelfBlob(key, lid, badFp)).toBeNull();
    // A hub name that could point the page elsewhere is dropped, not used.
    const badHub = await sealSelfBlob(
      key,
      lid,
      JSON.stringify({
        v: 1,
        r: "A".repeat(22),
        f: vector.fp,
        k: "x",
        n: "",
        h: "evil.com/x?y",
      }),
      nonce,
    );
    expect((await openSelfBlob(key, lid, badHub))?.hub).toBeNull();
  });
});

describe("the hub's lookup", () => {
  it("reads its answers", () => {
    expect(readSelfFind(200, { b: ["x", 3], tries_left: 4 })).toEqual({
      blobs: ["x"],
      triesLeft: 4,
    });
    expect(readSelfFind(404, { why: "no_code", tries_left: 2 })).toEqual({
      kind: "wrong",
      triesLeft: 2,
    });
    // An older hub: 404 without its word.
    expect(readSelfFind(404, null)).toEqual({ kind: "old_hub" });
    expect(readSelfFind(429, { why: "rate_limited", retry_s: 30 })).toEqual({
      kind: "busy",
      retryS: 30,
    });
    expect(readSelfFind(0, null)).toEqual({ kind: "unreachable" });
  });
  it("finds the ticket among the blobs, asking only with the lookup id", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      asked.push(url);
      return new Response(
        JSON.stringify({
          b: ["A".repeat(SELF_BLOB_LEN), vector.blob],
          tries_left: 5,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const r = await findSelf("k7qxm-2pa9f", "https://hub.example.com", {
      fetchImpl,
      rounds: vector.iterations,
    });
    expect(r.kind).toBe("found");
    expect(asked).toEqual([
      `https://hub.example.com/self/find?l=${vector.lid}`,
    ]);
    // Never the code itself.
    expect(asked[0]).not.toContain("K7QXM");
  }, 30_000);
  it("says wrong (with tries left) when no blob opens", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ b: [vector.blob], tries_left: 3 }), {
        status: 200,
      })) as unknown as typeof fetch;
    expect(
      await findSelf("K7QXM2PA9G", "https://h", { fetchImpl, rounds: FAST }),
    ).toEqual({ kind: "wrong", triesLeft: 3 });
    expect(await findSelf("short", "https://h", { fetchImpl })).toEqual({
      kind: "invalid",
    });
  });
});

describe("this device, remembered", () => {
  const dev = {
    room: "A".repeat(21) + "h",
    hub: "hub.phantomptr.com",
    device: "dev_12345678",
    secret: newDeviceSecret(),
    host: "Desk",
    saved: 1,
  };
  it("is kept and read back, and forgotten", () => {
    const s = memStore();
    expect(loadSelfDevice(s)).toBeNull();
    expect(saveSelfDevice(dev, s)).toBe(true);
    expect(loadSelfDevice(s)).toEqual(dev);
    forgetSelfDevice(s);
    expect(loadSelfDevice(s)).toBeNull();
  });
  it("ignores a record that is damaged", () => {
    const s = memStore();
    s.setItem(
      "ps5upload.self.v1",
      JSON.stringify({ v: 1, ...dev, secret: "short" }),
    );
    expect(loadSelfDevice(s)).toBeNull();
    s.setItem("ps5upload.self.v1", "{not json");
    expect(loadSelfDevice(s)).toBeNull();
  });
  it("has a 43-character secret and a plain name", () => {
    expect(newDeviceSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(
      selfDeviceName(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Tesla/2026.26",
      ),
    ).toBe("Tesla");
    expect(
      selfDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"),
    ).toBe("iPhone");
    expect(selfDeviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(
      "Windows PC",
    );
  });
});

describe("a page without WebCrypto (the app's web UI over http)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setSoftCrypto(null);
  });
  it("does the same in JavaScript: lookup id, blob, proofs", async () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    expect(canCheckCodes()).toBe(false);
    setSoftCrypto(softCrypto);
    expect(canCheckCodes()).toBe(true);
    const lid = await selfLookupId(vector.code);
    expect(lid).toBe(vector.lid);
    const key = await selfBlobKey(vector.code, lid, vector.iterations);
    const t = await openSelfBlob(key, lid, vector.blob);
    expect(t?.host).toBe("Desk");
    expect(await openSelfBlob(await selfBlobKey("K7QXM2PA9G", lid, 1000), lid, vector.blob)).toBeNull();
    expect(await deviceProof(vector.device_secret, vector.fp)).toBe(vector.device_proof);
    expect(await hostProof(vector.device_secret, vector.fp)).toBe(vector.host_proof);
  }, 30_000);
});

describe("what a device keeps of the PS5s at home", () => {
  it("their names and the engine's ids; a device kept by 13.1.35 still reads", () => {
    const s = memStore();
    const dev = { room: "A".repeat(21) + "h", hub: "hub.example.com", device: "dev_12345678", secret: "s".repeat(43), host: "Desk", saved: 1 };
    saveSelfDevice(dev, s);
    expect(loadSelfDevice(s)).toEqual(dev);
    expect(lastConsole(loadSelfDevice(s)!)).toBeNull();
    const consoles = [
      { id: "consoleA1", name: "Living room", now: false },
      { id: "consoleB2", name: "Bedroom", now: true },
    ];
    saveSelfDevice({ ...dev, consoles }, s);
    expect(lastConsole(loadSelfDevice(s)!)?.name).toBe("Bedroom");
    s.setItem("ps5upload.self.v1", JSON.stringify({ v: 1, ...dev, consoles: [{ id: "<b>", name: "x" }, consoles[0], null] }));
    expect(loadSelfDevice(s)!.consoles).toEqual([consoles[0]]);
  });
  it("what to call this device: a car, a phone, a computer, else a device", () => {
    expect(deviceWord("Mozilla/5.0 Chrome/136.0 Tesla/2026.26", 10)).toBe("car");
    expect(deviceWord("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", 5)).toBe("phone");
    expect(deviceWord("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari", 5)).toBe("phone");
    expect(deviceWord("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0)).toBe("computer");
    expect(deviceWord("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5)).toBe("device");
    expect(deviceWord("Mozilla/5.0 (SMART-TV; Linux; Tizen 7.0)", 0)).toBe("device");
  });
});

describe("the lookup through the app's engine", () => {
  it("asks this engine with the lookup id only, and an older engine is said as such", async () => {
    const asked: string[] = [];
    const f = (async (u: string) => {
      asked.push(u);
      return new Response(JSON.stringify({ why: "no_code", tries_left: 3 }), { status: 404 });
    }) as unknown as typeof fetch;
    expect(await findSelf("K7QXM-2PA9F", "http://127.0.0.1:19113", { fetchImpl: f, rounds: 1, viaEngine: true })).toEqual({ kind: "wrong", triesLeft: 3 });
    expect(asked).toEqual([`http://127.0.0.1:19113/api/join/self/find?l=${vector.lid}`]);
    expect(readSelfFind(404, { error: "not found" }, true)).toEqual({ kind: "old_hub" });
  });
});
