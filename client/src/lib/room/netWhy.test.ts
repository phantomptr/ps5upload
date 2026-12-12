import { afterEach, describe, expect, it } from "vitest";

import { ensureMyNet, fetchNetCheck, forgetMyNet, myNetTier } from "./myNet";
import {
  forwardPort,
  hasOutside,
  kindWords,
  kindsOfSdp,
  noDirectWhy,
  noKinds,
  noteCandidate,
  readNetCheck,
  readReason,
  sideOf,
  tierFromLetter,
  tierLetter,
  whyFailed,
  type NetSide,
  type NetTier,
} from "./netWhy";
import { checkLines, hostWhyText, netTierLabel } from "./netWhyText";
import { DEFAULT_QUERY, filterCount, keepForConnection, queryString, readCard } from "./rooms";

const tr = (_k: string, _v: Record<string, string | number> | undefined, f?: string) => f ?? "";

describe("a side's word", () => {
  it("travels as one letter; anything else is unknown", () => {
    for (const t of ["open", "moderate", "strict"] as NetTier[]) expect(tierFromLetter(tierLetter(t))).toBe(t);
    expect(tierLetter("unknown")).toBeNull();
    for (const junk of ["", "x", "open", "O", 1, null, undefined, {}]) expect(tierFromLetter(junk)).toBe("unknown");
  });
});

describe("candidate kinds (the engine's netcheck.rs counts the same)", () => {
  const SDP = [
    "v=0",
    "a=candidate:1 1 udp 2130706431 192.168.1.20 50000 typ host",
    "a=candidate:2 1 udp 2130706431 2001:db8:1::20 50001 typ host",
    "a=candidate:3 1 udp 1694498815 203.0.113.9 41000 typ srflx raddr 192.168.1.20 rport 50000",
    "a=candidate:4 1 udp 2130706431 0f1e2d3c-aaaa-bbbb-cccc-000000000001.local 50002 typ host",
    "a=candidate:5 1 udp 2130706431 fd00::20 50003 typ host",
    "a=candidate:6 1 udp 2130706431 100.100.0.2 50004 typ host",
    "a=mid:0",
  ].join("\r\n");

  it("are counted by kind, and the words hold no address", () => {
    const k = kindsOfSdp(SDP);
    expect(k).toEqual({ lan: 2, pub4: 0, v6: 1, tail: 1, stun4: 1, stun6: 0, hidden: 1, other: 0 });
    expect(hasOutside(k)).toBe(true);
    expect(kindWords(k)).toBe("lan:2 v6:1 tail:1 stun4:1 hidden:1");
    expect(kindWords(noKinds())).toBe("none");
  });

  it("a browser's own lines count too; TCP ones and junk do not", () => {
    const k = noKinds();
    noteCandidate(k, "candidate:842163049 1 udp 1677729535 198.51.100.4 51234 typ srflx raddr 0.0.0.0 rport 0 generation 0");
    noteCandidate(k, "candidate:7 1 udp 1677729535 2001:db8::7 51235 typ srflx raddr :: rport 0");
    noteCandidate(k, "candidate:8 1 tcp 1518280447 192.168.1.20 9 typ host tcptype active");
    noteCandidate(k, "candidate:9 1 udp 41885439 198.51.100.77 3478 typ relay raddr 0.0.0.0 rport 0");
    noteCandidate(k, "not a candidate");
    noteCandidate(k, "");
    expect(k).toEqual({ lan: 0, pub4: 0, v6: 0, tail: 0, stun4: 1, stun6: 1, hidden: 0, other: 1 });
    // Only home-network and hidden addresses: nothing anyone outside could send to.
    const inside = kindsOfSdp("a=candidate:1 1 udp 1 10.0.0.5 5 typ host\r\na=candidate:2 1 udp 1 x.local 5 typ host\r\n");
    expect(hasOutside(inside)).toBe(false);
    expect(sideOf(inside, "unknown")).toEqual({ tier: "unknown", outside: false, seen: true });
    expect(sideOf(noKinds(), "strict").seen).toBe(false);
  });
});

describe("why a connection could not be made (the engine's why_failed, case for case)", () => {
  const side = (tier: NetTier, outside: boolean): NetSide => ({ tier, outside, seen: true });
  const unseen: NetSide = { tier: "unknown", outside: false, seen: false };

  it("gives one reason from both sides' words and candidates", () => {
    expect(whyFailed(side("open", true), unseen)).toBe("unknown");
    expect(whyFailed(unseen, side("strict", true))).toBe("unknown");
    expect(whyFailed(side("open", true), side("unknown", false))).toBe("guest_udp");
    expect(whyFailed(side("unknown", false), side("moderate", true))).toBe("host_udp");
    expect(whyFailed(side("strict", true), side("strict", true), false)).toBe("both_strict");
    expect(whyFailed(side("open", true), side("moderate", true), false)).toBe("host_firewall");
    expect(whyFailed(side("open", true), side("unknown", true))).toBe("host_firewall");
    expect(whyFailed(side("open", true), side("moderate", true), true)).toBe("unknown");
    expect(whyFailed(side("strict", true), side("open", true))).toBe("guest_firewall");
    expect(whyFailed(side("strict", true), side("moderate", true))).toBe("host_strict");
    expect(whyFailed(side("strict", true), side("unknown", true))).toBe("host_strict");
    expect(whyFailed(side("moderate", true), side("strict", true))).toBe("guest_strict");
    expect(whyFailed(side("moderate", true), side("moderate", true))).toBe("unknown");
  });

  it("becomes the close a transport ends with; a reason that is not one is dropped", () => {
    expect(noDirectWhy("both_strict")).toBe("nd_both_strict");
    expect(noDirectWhy("guest_udp")).toBe("nd_guest_udp");
    expect(noDirectWhy("unknown")).toBe("no_direct");
    expect(readReason("host_firewall")).toBe("host_firewall");
    expect(readReason("203.0.113.9")).toBeNull();
    expect(readReason(null)).toBeNull();
  });

  it("is said to the host in words, or not at all when unknown", () => {
    for (const r of ["guest_udp", "host_udp", "both_strict", "host_firewall", "guest_firewall", "host_strict", "guest_strict"] as const) {
      expect(hostWhyText(tr, r)).toBeTruthy();
    }
    expect(hostWhyText(tr, "both_strict")).toContain("UPnP");
    expect(hostWhyText(tr, "host_firewall")).toContain("firewall");
    expect(hostWhyText(tr, "unknown")).toBeNull();
    expect(hostWhyText(tr, null)).toBeNull();
  });
});

const REPORT = {
  ran: true,
  age_s: 12,
  tier: "strict",
  open_by: null,
  tell: "full",
  stun: { asked: 2, answered: 2, addresses: 2 },
  router: { asked: true, upnp: false, pmp: false, mapped: false, via: null, shared: false },
  ipv6: { address: true, works: true, pinhole: null },
  firewall: { state: "blocked", os: "windows", program: "ps5upload-engine.exe" },
  port: { wanted: 41234, local: 0, taken: false },
  room_open: false,
};

describe("the connection check's report", () => {
  it("is read field by field; anything that is not a report is none", () => {
    const c = readNetCheck(REPORT)!;
    expect(c.tier).toBe("strict");
    expect(c.router).toEqual({ asked: true, answered: false, mapped: false, shared: false });
    expect(c.ipv6).toEqual({ address: true, works: true });
    expect(c.firewall).toEqual({ state: "blocked", program: "ps5upload-engine.exe" });
    expect(forwardPort(c)).toBe(41234);
    expect(c.ageS).toBe(12);
    expect(readNetCheck({ ran: false })).toBeNull();
    expect(readNetCheck(null)).toBeNull();
    expect(readNetCheck("strict")).toBeNull();
    // An engine that sends words this build does not know: unknown, never a crash.
    const odd = readNetCheck({ ran: true, tier: "great", open_by: "magic", tell: 7, firewall: { state: "maybe" } })!;
    expect(odd.tier).toBe("unknown");
    expect(odd.openBy).toBeNull();
    expect(odd.tell).toBe("no_answer");
    expect(odd.firewall.state).toBe("unknown");
    expect(forwardPort(odd)).toBeNull();
  });

  it("strict: says to turn on UPnP or forward the port, and what to allow in the firewall", () => {
    const l = checkLines(tr, readNetCheck(REPORT)!);
    expect(l.body).toContain("UPnP");
    expect(l.body).toContain("41234");
    const fw = l.notes.find((n) => n.id === "firewall")!;
    expect(fw.warn).toBe(true);
    expect(fw.text).toContain("ps5upload-engine.exe");
    expect(fw.text).toContain("41234");
    expect(l.notes.find((n) => n.id === "router")!.warn).toBe(true);
    expect(l.notes.find((n) => n.id === "ipv6")!.text).toContain("IPv6 works");
  });

  it("open, moderate and unknown each say what they mean; a taken port and a shared address are named", () => {
    const of = (over: Record<string, unknown>) => checkLines(tr, readNetCheck({ ...REPORT, ...over })!, 5000);
    expect(of({ tier: "open", open_by: "mapped" }).body).toContain("any network");
    expect(of({ tier: "open", open_by: "router" }).body).toContain("when your room opens");
    expect(of({ tier: "moderate" }).body).toContain("Most friends");
    expect(of({ tier: "unknown", tell: "one_server" }).body).toContain("one test server");
    expect(of({ tier: "unknown", tell: "no_answer" }).body).toContain("No test server");
    const taken = of({ port: { wanted: 41234, local: 50123, taken: true } }).notes.find((n) => n.id === "port")!;
    expect(taken.text).toContain("41234");
    expect(taken.text).toContain("50123");
    const shared = of({ router: { asked: true, upnp: true, shared: true } }).notes.find((n) => n.id === "shared")!;
    expect(shared.warn).toBe(true);
    expect(shared.text).toContain("Tailscale");
    // The firewall could not be read here: nothing is claimed about it.
    expect(of({ firewall: { state: "unknown", program: "" } }).notes.some((n) => n.id === "firewall")).toBe(false);
    // No port in the report: the one in the settings.
    expect(of({ port: { wanted: 0, local: 0, taken: false } }).body).toContain("5000");
    for (const t of ["open", "moderate", "strict", "unknown"] as NetTier[]) expect(netTierLabel(tr, t)).toBeTruthy();
  });

  it("an engine in Docker Desktop: says so, and sends nobody to the router's settings", () => {
    expect(readNetCheck(REPORT)!.dockerDesktop).toBe(false);
    const c = readNetCheck({ ...REPORT, docker_desktop: true })!;
    expect(c.dockerDesktop).toBe(true);
    const notes = checkLines(tr, c).notes;
    const docker = notes.find((n) => n.id === "docker")!;
    expect(docker.warn).toBe(true);
    expect(docker.text).toContain("Docker Desktop");
    expect(docker.text).toContain("Linux server");
    expect(notes.some((n) => n.id === "router" || n.id === "shared")).toBe(false);
  });
});

describe("the Rooms list and the host's network", () => {
  const entry = { room: "A".repeat(22), name: "Couch chaos", host: "Sam", tag: "4F2A", proto: 2, ver: "13.0.8", slots: [1, 4] };

  it("reads the host's letter; an older hub or host is unknown", () => {
    expect(readCard({ ...entry, net: "o" })!.net).toBe("open");
    expect(readCard({ ...entry, net: "s" })!.net).toBe("strict");
    expect(readCard(entry)!.net).toBe("unknown");
    expect(readCard({ ...entry, net: "<b>" })!.net).toBe("unknown");
  });

  it("\"Works with my connection\" asks the hub for open hosts and drops the rest here too", () => {
    expect(queryString({ ...DEFAULT_QUERY, open: true })).toContain("net=o");
    expect(queryString(DEFAULT_QUERY)).not.toContain("net=");
    expect(0 < filterCount({ ...DEFAULT_QUERY, open: true })).toBe(true);
    const cards = [{ net: "open" as NetTier }, { net: "moderate" as NetTier }, { net: "unknown" as NetTier }];
    // A hub from before the filter sends everything: only the open hosts are kept.
    expect(keepForConnection(cards, { open: true })).toEqual([{ net: "open" }]);
    expect(keepForConnection(cards, { open: false })).toHaveLength(3);
  });
});

describe("this device's own check (the apps)", () => {
  afterEach(() => forgetMyNet());
  const answers = (list: unknown[]) => {
    const asked: string[] = [];
    const f = (async (url: string) => {
      asked.push(url);
      const v = list.shift();
      if (v === undefined) throw new Error("offline");
      return { ok: v !== 404, json: async () => v } as Response;
    }) as unknown as typeof fetch;
    return { f, asked };
  };

  it("takes the last report when it is fresh, and runs one when there is none or it is old", async () => {
    expect(myNetTier()).toBe("unknown");
    const fresh = answers([REPORT]);
    expect(await ensureMyNet("http://127.0.0.1:19113/", 1_000_000, fresh.f)).toBe("strict");
    expect(fresh.asked).toEqual(["http://127.0.0.1:19113/api/join/netcheck"]);
    // Asked again within the minute: nothing goes out.
    expect(await ensureMyNet("http://127.0.0.1:19113", 1_010_000, fresh.f)).toBe("strict");
    expect(fresh.asked).toHaveLength(1);
    forgetMyNet();
    const none = answers([{ ran: false }, { ...REPORT, tier: "open" }]);
    expect(await ensureMyNet("http://127.0.0.1:19113", 2_000_000, none.f)).toBe("open");
    expect(none.asked[1]).toBe("http://127.0.0.1:19113/api/join/netcheck?run=1");
    forgetMyNet();
    const old = answers([{ ...REPORT, age_s: 4000 }, { ...REPORT, tier: "moderate", age_s: 0 }]);
    expect(await ensureMyNet("http://127.0.0.1:19113", 3_000_000, old.f)).toBe("moderate");
  });

  it("an engine without the check, or one that can't be reached, leaves it unknown", async () => {
    expect(await fetchNetCheck("http://127.0.0.1:19113", true, answers([404]).f)).toBeNull();
    expect(await fetchNetCheck("http://127.0.0.1:19113", true, answers([]).f)).toBeNull();
    expect(myNetTier()).toBe("unknown");
  });
});
