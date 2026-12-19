import { describe, expect, it } from "vitest";
import {
  isPackageFile,
  torboxLibrary,
  torboxLink,
  torboxSignInPoll,
  torboxSignInStart,
} from "./torbox";

const BASE = "http://127.0.0.1:19113/api/torbox";

/** A fetch stub that records each call and answers with `body` and `status`. */
function stub(status: number, body: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

describe("TorBox calls to the engine", () => {
  it("starts a sign-in with a POST and returns the code the user types", async () => {
    const { calls, fetchImpl } = stub(200, {
      user_code: "ABCD-1234",
      verify_url: "https://tor.box/link",
      expires_in: 600,
      interval: 5,
    });
    const code = await torboxSignInStart(fetchImpl);
    expect(code.user_code).toBe("ABCD-1234");
    expect(calls[0].url).toBe(`${BASE}/signin/start`);
    expect(calls[0].init?.method).toBe("POST");
  });

  it("polls and reports the state the screen waits on", async () => {
    const { fetchImpl } = stub(200, { status: "slow_down" });
    expect(await torboxSignInPoll(fetchImpl)).toEqual({ status: "slow_down" });
  });

  it("asks for one kind of library, at the offset given", async () => {
    const { calls, fetchImpl } = stub(200, { items: [{ id: 1 }] });
    const items = await torboxLibrary("usenet", 100, fetchImpl);
    expect(items).toEqual([{ id: 1 }]);
    expect(calls[0].url).toBe(`${BASE}/library?kind=usenet&offset=100`);
  });

  it("sends the item and file a link is wanted for, and returns the link", async () => {
    const { calls, fetchImpl } = stub(200, { url: "https://cdn.example.net/a.pkg?sig=1" });
    const url = await torboxLink("torrents", 77, 3, fetchImpl);
    expect(url).toBe("https://cdn.example.net/a.pkg?sig=1");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ kind: "torrents", item_id: 77, file_id: 3 });
  });

  it("shows the engine's sentence when a call fails", async () => {
    const { fetchImpl } = stub(401, { error: "Sign in to TorBox first." });
    await expect(torboxLibrary("torrents", 0, fetchImpl)).rejects.toThrow("Sign in to TorBox first.");
  });

  it("falls back to the status when the engine sends no sentence", async () => {
    const fetchImpl = async () => new Response("not json", { status: 502 });
    await expect(torboxLibrary("torrents", 0, fetchImpl)).rejects.toThrow("HTTP 502");
  });
});

describe("isPackageFile", () => {
  it("accepts packages in any letter case and refuses other files", () => {
    expect(isPackageFile("UP0001.pkg")).toBe(true);
    expect(isPackageFile("Game.PKG")).toBe(true);
    expect(isPackageFile("game.zip")).toBe(false);
    expect(isPackageFile("pkg.txt")).toBe(false);
    expect(isPackageFile("notes.pkg.zip")).toBe(false);
  });
});
