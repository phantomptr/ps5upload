import { beforeEach, describe, expect, it } from "vitest";

import {
  clearHelperSend,
  helperSendFor,
  noteHelperAnswer,
  runHelperSend,
  useHelperSendStore,
  type HelperSendDeps,
  type HelperSendText,
} from "./helperSend";

const A = "192.168.0.5";
const B = "192.168.0.6";

const text: HelperSendText = {
  checkingLoader: "checking loader",
  stuck: "loader stuck",
  notAPs5: "not a PS5",
  sending: (elf) => `sending ${elf}`,
  waiting: "waiting for boot",
  running: "helper running",
  timeout: (tail) => `did not come up.${tail}`,
  notPaired: () => "pair with your PS5",
  engineUnreachable: (e: string) => `engine unreachable: ${e}`,
};

function world(over: Partial<HelperSendDeps> = {}) {
  const log: string[] = [];
  let release: (() => void) | null = null;
  const gate = { p: null as Promise<void> | null };
  const deps: HelperSendDeps = {
    waitForLoader: async () => "ready",
    bundledPath: async () => "/app/ps5upload.elf",
    send: async (host) => {
      log.push(`send ${host}`);
      if (gate.p) await gate.p;
    },
    check: async () => ({ reachable: true }),
    isNotPaired: (e) => e.includes("not paired"),
    sleep: async () => {},
    setProbing: (host, on) => log.push(`probing ${host} ${on}`),
    onUp: (host) => log.push(`up ${host}`),
    onOk: (host, msg) => log.push(`ok ${host} ${msg}`),
    onNotPaired: (host) => log.push(`pairing ${host}`),
    maxAttempts: 3,
    ...over,
  };
  return {
    deps,
    log,
    /** Holds the send until the returned function is called. */
    holdSend() {
      gate.p = new Promise<void>((r) => (release = r));
      return () => {
        gate.p = null;
        release?.();
      };
    },
  };
}

const at = (host: string) => helperSendFor(useHelperSendStore.getState(), host);
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("runHelperSend", () => {
  beforeEach(() => useHelperSendStore.setState({ byHost: {} }));

  it("is busy with its phase and message in the store while sending, with no screen mounted", async () => {
    const w = world();
    const release = w.holdSend();
    const p = runHelperSend(A, w.deps, text);
    await tick();
    expect(at(A)).toMatchObject({
      state: "busy",
      phase: "sending",
      msg: "sending /app/ps5upload.elf",
    });
    release();
    await p;
  });

  it("ends ok: nothing transient is left and the console is reported up", async () => {
    const w = world();
    expect(await runHelperSend(A, w.deps, text)).toBe("ok");
    expect(at(A)).toBeNull();
    expect(w.log).toEqual([
      `probing ${A} true`,
      `send ${A}`,
      `up ${A}`,
      `ok ${A} helper running`,
    ]);
  });

  it("waits for the new helper while the replaced one still answers", async () => {
    const versions = ["8.9.0", "8.9.0", "8.11.0"];
    let probes = 0;
    const w = world({
      check: async () => ({ reachable: true, payloadVersion: versions[probes++] ?? "8.11.0" }),
      isNew: (p) => (p as { payloadVersion?: string }).payloadVersion !== "8.9.0",
    });
    expect(await runHelperSend(A, w.deps, text)).toBe("ok");
    expect(probes).toBe(3);
  });

  it("ends when the status poll saw the new helper, though it is gone by its own next look", async () => {
    type P = { reachable: boolean; payloadVersion?: string };
    let looks = 0;
    const w = world({
      check: async () => {
        looks++;
        return { reachable: false, error: "connection refused" };
      },
      isNew: (p) => (p as P).payloadVersion === "8.11.0",
      // The first wait is over at once; the ones between looks last until something else ends them.
      sleep: (ms) => (ms > 1000 ? Promise.resolve() : new Promise(() => {})),
    });
    const run = runHelperSend(A, w.deps, text);
    await tick();
    expect(at(A)?.phase).toBe("waiting");
    const now = Date.now() + 1000;
    // Not this console, not the new helper, not asked since the send, no answer: none count.
    noteHelperAnswer(B, { reachable: true, payloadVersion: "8.11.0" } as P, now);
    noteHelperAnswer(A, { reachable: true, payloadVersion: "8.9.0" } as P, now);
    noteHelperAnswer(A, { reachable: true, payloadVersion: "8.11.0" } as P, now - 60_000);
    noteHelperAnswer(A, { reachable: false }, now);
    await tick();
    expect(at(A)?.phase).toBe("waiting");
    noteHelperAnswer(`${A}:9120`, { reachable: true, payloadVersion: "8.11.0" } as P, now);
    expect(await run).toBe("ok");
    expect(looks).toBe(1);
    expect(at(A)).toBeNull();
    expect(w.log).toContain(`up ${A}`);
  });

  it("times out when only the replaced helper ever answers", async () => {
    const w = world({
      check: async () => ({ reachable: true, payloadVersion: "8.9.0" }),
      isNew: (p) => (p as { payloadVersion?: string }).payloadVersion !== "8.9.0",
    });
    expect(await runHelperSend(A, w.deps, text)).toBe("fail");
  });

  it("does not send to a stuck loader", async () => {
    const w = world({ waitForLoader: async () => "stuck" });
    expect(await runHelperSend(A, w.deps, text)).toBe("fail");
    expect(at(A)).toMatchObject({ state: "fail", msg: "loader stuck" });
    expect(w.log).not.toContain(`send ${A}`);
    expect(w.log[w.log.length - 1]).toBe(`probing ${A} false`);
  });

  it("sends nothing to an address that isn't a PS5, and says so", async () => {
    const w = world({ waitForLoader: async () => "not-a-ps5" });
    expect(await runHelperSend(A, w.deps, text)).toBe("fail");
    expect(at(A)).toMatchObject({ state: "fail", msg: "not a PS5" });
    expect(w.log).not.toContain(`send ${A}`);
  });

  it("keeps the send's own error when the send fails", async () => {
    const w = world({
      send: async () => {
        throw new Error("connect 9021: refused");
      },
    });
    await runHelperSend(A, w.deps, text);
    expect(at(A)).toMatchObject({
      state: "fail",
      msg: "connect 9021: refused",
    });
  });

  it("gives up after its attempts with the last probe error", async () => {
    let probes = 0;
    const w = world({
      check: async () => {
        probes += 1;
        return { reachable: false, error: "mgmt refused" };
      },
    });
    expect(await runHelperSend(A, w.deps, text)).toBe("fail");
    expect(probes).toBe(3);
    expect(at(A)).toMatchObject({
      state: "fail",
      msg: "did not come up. Last probe: mgmt refused.",
    });
    expect(w.log[w.log.length - 1]).toBe(`probing ${A} false`);
  });

  it("says the app's own engine is unreachable instead of blaming the helper", async () => {
    const engineErr =
      "error sending request for url (http://127.0.0.1:19113/api/ps5/status?addr=192.168.0.54:9113)";
    let probes = 0;
    const w = world({
      maxAttempts: 20,
      check: async () => {
        probes += 1;
        throw new Error(engineErr);
      },
    });
    expect(await runHelperSend(A, w.deps, text)).toBe("fail");
    // Three misses in a row end the wait; the full 20 would only delay the same answer.
    expect(probes).toBe(3);
    expect(at(A)).toMatchObject({
      state: "fail",
      msg: `engine unreachable: ${engineErr}`,
    });
  });

  it("names the engine when the send itself could not reach it", async () => {
    const w = world({
      send: async () => {
        throw new Error(
          "error sending request for url (http://127.0.0.1:19113/api/payload/send)",
        );
      },
    });
    expect(await runHelperSend(A, w.deps, text)).toBe("fail");
    expect(at(A)?.msg).toMatch(/^engine unreachable: /);
  });

  it("stops polling and opens pairing when the helper answers but is not paired", async () => {
    let probes = 0;
    const w = world({
      check: async () => {
        probes += 1;
        return { reachable: false, error: "this device is not paired" };
      },
    });
    expect(await runHelperSend(A, w.deps, text)).toBe("fail");
    expect(probes).toBe(1);
    expect(at(A)).toMatchObject({ state: "fail", msg: "pair with your PS5" });
    expect(w.log).toContain(`pairing ${A}`);
  });

  it("ignores a second send to a console that is already being sent to", async () => {
    const w = world();
    const release = w.holdSend();
    const first = runHelperSend(A, w.deps, text);
    await tick();
    expect(await runHelperSend(A, w.deps, text)).toBe("busy");
    release();
    await first;
    expect(w.log.filter((l) => l.startsWith("send"))).toHaveLength(1);
  });

  it("keeps each console's send apart", async () => {
    const w = world();
    const release = w.holdSend();
    const a = runHelperSend(A, w.deps, text);
    await tick();
    expect(at(A)?.state).toBe("busy");
    expect(at(B)).toBeNull();
    release();
    await a;
  });

  it("clear forgets a failure and leaves a running send alone", async () => {
    const w = world({ waitForLoader: async () => "stuck" });
    await runHelperSend(A, w.deps, text);
    clearHelperSend(A);
    expect(at(A)).toBeNull();
    const w2 = world();
    const release = w2.holdSend();
    const p = runHelperSend(A, w2.deps, text);
    await tick();
    clearHelperSend(A);
    expect(at(A)?.state).toBe("busy");
    release();
    await p;
  });
});

describe("a helper kept because its loader takes nothing from this device (#1353)", () => {
  it("is marked, so that the step offers the update for the next restart", async () => {
    const kept =
      "The PS5's payload loader (port 9021) is closed, so the helper that runs now was kept and nothing was sent: replacing it through Payload Manager has crashed a PS5. (connect: refused)";
    const w = world({
      send: async () => {
        throw new Error(kept);
      },
    });
    await runHelperSend("192.0.2.9", w.deps, text);
    expect(at("192.0.2.9")).toMatchObject({ state: "fail", kept: true });
    const other = world({
      send: async () => {
        throw new Error("the ELF is missing");
      },
    });
    await runHelperSend("192.0.2.10", other.deps, text);
    expect(at("192.0.2.10")?.kept).toBeUndefined();
  });
});
