import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchTitleInfo,
  metaSourceForTitleId,
  onTitleLookupRound,
  parsePatchesHtml,
  patchesSiteName,
  patchesSiteUrl,
  platformForTitleId,
  readTitleCache,
  retryTitleLookups,
  findTitleId,
  writeTitleCache,
} from "./titleDetails";
import { installWindowStub } from "../test-utils/storage";

// Stub the Tauri `invoke` channel. The title-meta code path goes:
// titleDetails.ts -> invoke("title_meta_fetch", {url}) -> Rust. The
// Rust side returns the response body as a string; the stub mimics
// that contract by holding a function the individual tests install.
let invokeImpl: (cmd: string, args?: unknown) => Promise<unknown> = async () => {
  throw new Error("invoke stub not installed");
};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeImpl(cmd, args),
}));
// invokeLogged branches on isTauriEnv() to route to browserInvoke instead of
// the mocked Tauri invoke above; force the Tauri path so this mock is used.
vi.mock("./tauriEnv", () => ({ isTauriEnv: () => true }));

function installInvokeStub(impl: typeof invokeImpl) {
  invokeImpl = impl;
}

/** Skeleton of what the patches sites return for a known title —
 *  only the two pieces we actually parse. PS5 (prosperopatches) has
 *  a bare `<title>`, PS4 (orbispatches) appends a " | sitename"
 *  suffix; the parser handles both. */
function makeProsperoHtml(titleId: string, displayName: string): string {
  return `<!doctype html><html><head>
    <title>${titleId}: ${displayName}</title>
    <meta name="twitter:image" content="https://cdn.prosperopatches.com/titles/${titleId}_abc/icon0.webp">
  </head><body></body></html>`;
}
function makeOrbisHtml(titleId: string, displayName: string): string {
  return `<!doctype html><html><head>
    <title>${titleId}: ${displayName} | ORBISPatches.com</title>
    <meta name="twitter:image" content="https://cdn.orbispatches.com/titles/${titleId}_xyz/icon0.webp">
  </head><body></body></html>`;
}

describe("metaSourceForTitleId", () => {
  it("routes PPSA##### to prosperopatches (PS5)", () => {
    const src = metaSourceForTitleId("PPSA01285");
    expect(src?.url).toBe("https://prosperopatches.com/PPSA01285");
    expect(src?.siteName).toBe("PROSPEROPatches");
  });

  it("routes CUSA##### to orbispatches (PS4)", () => {
    const src = metaSourceForTitleId("CUSA57609");
    expect(src?.url).toBe("https://orbispatches.com/CUSA57609");
    expect(src?.siteName).toBe("ORBISPatches");
  });

  it("returns null for prefixes that don't run on PS5 (PCSA/NPXS/etc.)", () => {
    expect(metaSourceForTitleId("PCSE00001")).toBeNull();
    expect(metaSourceForTitleId("NPXS40000")).toBeNull();
  });
});

describe("findTitleId", () => {
  it("extracts the title id from a full ContentID", () => {
    expect(findTitleId("EP4040-PPSA01342_00-DEADSPACEPS5BB00")).toBe(
      "PPSA01342",
    );
    expect(findTitleId("UP0006-CUSA57609_00-CARDEALERSIM0000")).toBe(
      "CUSA57609",
    );
  });
  it("returns null for headerless / unrecognizable ids", () => {
    expect(findTitleId("")).toBeNull();
    expect(findTitleId(null)).toBeNull();
    expect(findTitleId(undefined)).toBeNull();
    expect(findTitleId("EP4040-XX_00")).toBeNull();
  });
});

describe("platformForTitleId", () => {
  it("maps CUSA → ps4 and PPSA/PCSA → ps5", () => {
    expect(platformForTitleId("CUSA12345")).toBe("ps4");
    expect(platformForTitleId("PPSA01342")).toBe("ps5");
    expect(platformForTitleId("PCSA00001")).toBe("ps5");
  });
  it("returns null for unknown prefixes / empty", () => {
    expect(platformForTitleId("NPXS40000")).toBeNull();
    expect(platformForTitleId(null)).toBeNull();
  });
});

describe("title cache", () => {
  beforeEach(() => {
    installWindowStub();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns undefined for a missing entry so caller knows to fetch", () => {
    expect(readTitleCache("PPSA00001")).toBeUndefined();
  });

  it("round-trips a positive cache hit", () => {
    writeTitleCache("PPSA00002", { title: "Cool Game" });
    expect(readTitleCache("PPSA00002")).toEqual({ title: "Cool Game" });
  });

  it("remembers a 'no data' miss as null so we don't re-fetch", () => {
    writeTitleCache("PPSA00003", null);
    expect(readTitleCache("PPSA00003")).toBeNull();
  });
});

describe("patchesSiteUrl / patchesSiteName", () => {
  it("returns the canonical PS5 url + site name for PPSA ids", () => {
    expect(patchesSiteUrl("PPSA01285")).toBe(
      "https://prosperopatches.com/PPSA01285",
    );
    expect(patchesSiteName("PPSA01285")).toBe("PROSPEROPatches");
  });

  it("returns the canonical PS4 url + site name for CUSA ids", () => {
    expect(patchesSiteUrl("CUSA57609")).toBe(
      "https://orbispatches.com/CUSA57609",
    );
    expect(patchesSiteName("CUSA57609")).toBe("ORBISPatches");
  });

  it("returns null when there's no upstream we'd query", () => {
    expect(patchesSiteUrl("PCSE12345")).toBeNull();
    expect(patchesSiteName("PCSE12345")).toBeNull();
  });
});

describe("parsePatchesHtml", () => {
  const PROSPERO_RE = /^https:\/\/cdn\.prosperopatches\.com\//;
  const ORBIS_RE = /^https:\/\/cdn\.orbispatches\.com\//;

  it("extracts title and cover image from a PS5 (prosperopatches) page", () => {
    const html = makeProsperoHtml("PPSA01285", "Returnal");
    const info = parsePatchesHtml(html, PROSPERO_RE);
    expect(info?.title).toBe("Returnal");
    expect(info?.coverImageUrl).toBe(
      "https://cdn.prosperopatches.com/titles/PPSA01285_abc/icon0.webp",
    );
  });

  it("strips the ' | ORBISPatches.com' suffix from PS4 page titles", () => {
    const html = makeOrbisHtml("CUSA57609", "Car Dealer Simulator");
    const info = parsePatchesHtml(html, ORBIS_RE);
    expect(info?.title).toBe("Car Dealer Simulator");
    expect(info?.coverImageUrl).toContain("cdn.orbispatches.com");
  });

  it("rejects cover URLs that don't match the platform's CDN", () => {
    // A prosperopatches page that somehow points at the orbis CDN
    // would be tampering — drop the cover URL, keep the title.
    const html = `<html><head>
      <title>PPSA00001: Wrong CDN</title>
      <meta name="twitter:image" content="https://cdn.orbispatches.com/sneaky.webp">
    </head></html>`;
    const info = parsePatchesHtml(html, PROSPERO_RE);
    expect(info?.title).toBe("Wrong CDN");
    expect(info?.coverImageUrl).toBeUndefined();
  });

  it("ignores cover-image meta values from totally unrelated hosts", () => {
    const html = `<html><head>
      <title>PPSA00099: Spoofy</title>
      <meta name="twitter:image" content="https://evil.example.com/sneaky.webp">
    </head></html>`;
    const info = parsePatchesHtml(html, PROSPERO_RE);
    expect(info?.title).toBe("Spoofy");
    expect(info?.coverImageUrl).toBeUndefined();
  });

  it("returns null when neither title nor cover are present", () => {
    expect(
      parsePatchesHtml("<html><head></head></html>", PROSPERO_RE),
    ).toBeNull();
  });

  it("falls back to og:image when twitter:image is absent", () => {
    const html = `<html><head>
      <title>PPSA00100: Fallback</title>
      <meta property="og:image" content="https://cdn.prosperopatches.com/titles/PPSA00100_x/icon0.webp">
    </head></html>`;
    const info = parsePatchesHtml(html, PROSPERO_RE);
    expect(info?.coverImageUrl).toContain("PPSA00100");
  });
});

describe("fetchTitleInfo", () => {
  beforeEach(() => {
    installWindowStub();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    invokeImpl = async () => {
      throw new Error("invoke stub not installed");
    };
  });

  it("rejects malformed title ids without hitting the network", async () => {
    let calls = 0;
    installInvokeStub(async () => {
      calls += 1;
      return "";
    });
    expect(await fetchTitleInfo("not-an-id")).toBeNull();
    expect(await fetchTitleInfo("PPSA1")).toBeNull();
    expect(calls).toBe(0);
  });

  it("skips the network for prefixes we don't resolve (PCSE/NPXS/etc.)", async () => {
    let calls = 0;
    installInvokeStub(async () => {
      calls += 1;
      return "";
    });
    expect(await fetchTitleInfo("PCSE00123")).toBeNull();
    expect(calls).toBe(0);
  });

  it("hits prosperopatches for a PS5 title and caches the parsed result", async () => {
    let seenUrl = "";
    installInvokeStub(async (_cmd, args) => {
      seenUrl = (args as { url: string }).url;
      return makeProsperoHtml("PPSA00099", "Test PS5 Title");
    });
    const info = await fetchTitleInfo("PPSA00099");
    expect(info?.title).toBe("Test PS5 Title");
    expect(info?.coverImageUrl).toContain("cdn.prosperopatches.com");
    expect(seenUrl).toBe("https://prosperopatches.com/PPSA00099");
  });

  it("hits orbispatches for a PS4 title and strips the site suffix from the title", async () => {
    let seenUrl = "";
    installInvokeStub(async (_cmd, args) => {
      seenUrl = (args as { url: string }).url;
      return makeOrbisHtml("CUSA57609", "Car Dealer Simulator");
    });
    const info = await fetchTitleInfo("CUSA57609");
    expect(info?.title).toBe("Car Dealer Simulator");
    expect(info?.coverImageUrl).toContain("cdn.orbispatches.com");
    expect(seenUrl).toBe("https://orbispatches.com/CUSA57609");
  });

  it("caches a 404 / parse-failure as null so the modal doesn't re-fetch every open", async () => {
    let calls = 0;
    installInvokeStub(async () => {
      calls += 1;
      throw new Error("title-meta http 404");
    });
    expect(await fetchTitleInfo("PPSA99999")).toBeNull();
    const earlierCalls = calls;
    expect(await fetchTitleInfo("PPSA99999")).toBeNull();
    expect(calls).toBe(earlierCalls);
  });
});

// #1406: a page without internet held every connection to the engine with these.
describe("fetchTitleInfo for a long list", () => {
  beforeEach(() => {
    installWindowStub();
    vi.useFakeTimers();
  });
  afterEach(() => {
    // Whatever a test left paused is over.
    retryTitleLookups();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const ids = Array.from({ length: 8 }, (_, i) => `PPSA4000${i}`);
  const idOf = (args: unknown) => (args as { url: string }).url.slice(-9);
  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** Requests held until the test answers them. */
  function held() {
    const open: { id: string; retry: boolean; ok: () => void; fail: (why: string) => void }[] = [];
    installInvokeStub(
      (_cmd, args) =>
        new Promise((resolve, reject) => {
          const id = idOf(args);
          open.push({
            id,
            retry: (args as { retry?: boolean }).retry === true,
            ok: () => resolve(makeProsperoHtml(id, `Game ${id}`)),
            fail: (why) => reject(new Error(why)),
          });
        }),
    );
    return open;
  }

  it("asks for two at a time, those on the screen first", async () => {
    const open = held();
    const all = ids.map((id, i) => fetchTitleInfo(id, undefined, { rank: () => (i >= 6 ? 0 : i === 5 ? 1 : 2) }));
    await settle();
    expect(open.map((o) => o.id)).toEqual([ids[6], ids[7]]);
    open[0].ok();
    await settle();
    expect(open.map((o) => o.id)).toEqual([ids[6], ids[7], ids[5]]);
    for (let i = 1; i < ids.length; i++) {
      open[i].ok();
      await settle();
    }
    expect((await Promise.all(all)).map((r) => r?.title)).toEqual(ids.map((id) => `Game ${id}`));
  });

  it("does not ask for what nobody waits for any more", async () => {
    const open = held();
    const left = new AbortController();
    const all = ids.map((id, i) => fetchTitleInfo(id, i === 2 || i === 3 ? left.signal : undefined));
    // Somebody else still wants the third.
    const third = fetchTitleInfo(ids[2]);
    await settle();
    left.abort();
    await expect(all[3]).resolves.toBeNull();
    for (let i = 0; i < 7; i++) {
      open[i].ok();
      await settle();
    }
    expect(open.map((o) => o.id)).toEqual(ids.filter((id) => id !== ids[3]));
    expect((await third)?.title).toBe(`Game ${ids[2]}`);
  });

  it("stops asking a site that can't be reached, says when to ask again, and shows what it knew", async () => {
    const open = held();
    // Too old to be trusted, better than nothing.
    writeTitleCache(ids[7], { title: "Known from last month" });
    vi.setSystemTime(Date.now() + 30 * 24 * 3600 * 1000);
    const rounds = vi.fn();
    const stop = onTitleLookupRound(rounds);

    const all = ids.map((id) => fetchTitleInfo(id));
    await settle();
    open[0].fail("title-meta offline for 60 s: prosperopatches.com could not be reached (io)");
    open[1].fail("title-meta offline for 60 s: prosperopatches.com could not be reached (io)");
    const got = await Promise.all(all);
    expect(got.map((g) => g?.title)).toEqual([...Array(7).fill(undefined), "Known from last month"]);
    expect(await fetchTitleInfo(ids[3])).toBeNull();
    expect(open).toHaveLength(2);
    // The failure is the internet's: no game is remembered as unknown.
    expect(readTitleCache(ids[0])).toBeUndefined();
    // The other site was not said to be gone.
    void fetchTitleInfo("CUSA40000");
    await settle();
    expect(open).toHaveLength(3);
    open[2].ok();

    await vi.advanceTimersByTimeAsync(59_000);
    expect(rounds).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(rounds).toHaveBeenCalledTimes(1);
    const again = fetchTitleInfo(ids[3]);
    await settle();
    expect(open).toHaveLength(4);
    open[3].ok();
    expect((await again)?.title).toBe(`Game ${ids[3]}`);
    stop();
  });

  it("asks at once when the user asks, past the engine's pause too", async () => {
    const open = held();
    const first = fetchTitleInfo(ids[0]);
    await settle();
    open[0].fail("title-meta offline for 300 s: prosperopatches.com could not be reached (io)");
    await first;

    // One game opened by hand.
    void fetchTitleInfo(ids[1], undefined, { retry: true });
    await settle();
    expect(open[1]).toMatchObject({ id: ids[1], retry: true });
    open[1].fail("title-meta offline for 300 s: prosperopatches.com could not be reached (io)");
    await settle();

    // Refresh: the rows ask again, and one request tells the engine to.
    const rounds = vi.fn();
    const stop = onTitleLookupRound(rounds);
    retryTitleLookups();
    expect(rounds).toHaveBeenCalledTimes(1);
    void fetchTitleInfo(ids[2]);
    void fetchTitleInfo(ids[3]);
    await settle();
    expect(open.slice(2).map((o) => o.retry)).toEqual([true, false]);
    // The second is told to wait while the first still tries; the first gets through, so
    // everybody asks again now and not in 25 s.
    open[3].fail("title-meta offline for 25 s: prosperopatches.com could not be reached (io)");
    await settle();
    open[2].ok();
    await settle();
    expect(rounds).toHaveBeenCalledTimes(2);
    stop();
  });
});
