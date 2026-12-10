import { afterEach, describe, expect, it, vi } from "vitest";

import { RemotePlayOffError, pairForWake } from "../api/ps5";
import { PairingDeclinedError, pairAskingFirst } from "./pairConsole";

const PAIRED = {
  credential: "1",
  regist_key: "",
  rp_key: "",
  nickname: "PS5",
  mac: "",
  account_id_b64: "iHdmVUQzIhE=",
  account_via: "foreground",
};

const OFF = { error: "Remote Play is off on the PS5", code: "remote_play_off", service_off: true, user_off: false };

describe("pairing when Remote Play is off on the PS5", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("the engine's remote_play_off answer becomes a RemotePlayOffError saying what is off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(OFF), { status: 409 })));
    const e = await pairForWake("192.168.1.100", "192.168.1.100:9113").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RemotePlayOffError);
    expect((e as RemotePlayOffError).serviceOff).toBe(true);
    expect((e as RemotePlayOffError).userOff).toBe(false);
  });

  it("a yes pairs again with the setting switched on", async () => {
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { turn_on_remote_play?: boolean };
      bodies.push(body);
      return body.turn_on_remote_play
        ? new Response(JSON.stringify(PAIRED), { status: 200 })
        : new Response(JSON.stringify(OFF), { status: 409 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ask = vi.fn(async () => true);
    const r = await pairAskingFirst((on) => pairForWake("192.168.1.100", "192.168.1.100:9113", undefined, on), ask);
    expect(r.nickname).toBe("PS5");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(bodies).toEqual([
      { host: "192.168.1.100", addr: "192.168.1.100:9113" },
      { host: "192.168.1.100", addr: "192.168.1.100:9113", turn_on_remote_play: true },
    ]);
  });

  it("a no changes nothing: no second call, and the pairing ends as declined", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(OFF), { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      pairAskingFirst((on) => pairForWake("192.168.1.100", undefined, undefined, on), async () => false),
    ).rejects.toBeInstanceOf(PairingDeclinedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("nobody is asked when Remote Play is on, or when the failure is something else", async () => {
    const ask = vi.fn(async () => true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(PAIRED), { status: 200 })));
    await pairAskingFirst((on) => pairForWake("192.168.1.100", undefined, undefined, on), ask);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "refused" }), { status: 502 })));
    await expect(pairAskingFirst((on) => pairForWake("192.168.1.100", undefined, undefined, on), ask)).rejects.toThrow(
      "refused",
    );
    expect(ask).not.toHaveBeenCalled();
  });
});
