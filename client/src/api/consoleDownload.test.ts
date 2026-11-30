import { describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine.test" }));

import { consoleLinkScheme, nameFromLink, startConsoleDownload } from "./consoleDownload";

describe("consoleLinkScheme", () => {
  it("accepts http and https links with a host", () => {
    expect(consoleLinkScheme("http://files.test/a.bin")).toBe("http");
    expect(consoleLinkScheme("  HTTPS://cdn.test:8443/a?b=c ")).toBe("https");
    expect(consoleLinkScheme("http://10.0.0.2")).toBe("http");
  });

  it("refuses what the console cannot download", () => {
    for (const bad of [
      "",
      "files.test/a.bin",
      "ftp://files.test/a",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://user:pw@files.test/a",
      "http://[::1]/a",
      "http://files.test/a#frag",
      "http://files.test/a b",
      "http:///a",
    ]) {
      expect(consoleLinkScheme(bad), bad).toBeNull();
    }
  });
});

describe("nameFromLink", () => {
  it("takes the last part of the path, decoded", () => {
    expect(nameFromLink("http://h/dir/My%20Game.pkg?token=1")).toBe("My Game.pkg");
    expect(nameFromLink("https://h/a/b.tar.gz#x")).toBe("b.tar.gz");
  });

  it("is empty when the link names no file, and never a path", () => {
    expect(nameFromLink("http://h/")).toBe("");
    expect(nameFromLink("http://h")).toBe("");
    expect(nameFromLink("http://h/a/..%2F..%2Fevil")).toBe("evil");
    expect(nameFromLink("http://h/.hidden")).toBe("hidden");
    expect(nameFromLink("http://h/100%")).toBe("100%");
  });
});

describe("startConsoleDownload", () => {
  it("posts the choices and returns the job id", async () => {
    const fetchImpl = vi.fn(
      async (_input: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ job_id: "j1" }), { status: 202 }),
    );
    const id = await startConsoleDownload(
      {
        addr: "192.168.0.5",
        url: " https://h/a.bin ",
        destDir: "/data/dl",
        fileName: "a.bin",
        overwrite: true,
        insecureTls: true,
      },
      fetchImpl,
    );
    expect(id).toBe("j1");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://engine.test/api/ps5/fs/download-url");
    expect(JSON.parse(String(init?.body))).toEqual({
      addr: "192.168.0.5",
      url: "https://h/a.bin",
      dest_dir: "/data/dl",
      file_name: "a.bin",
      overwrite: true,
      insecure_tls: true,
    });
  });

  it("defaults to no overwrite and verified-only", async () => {
    const fetchImpl = vi.fn(
      async (_input: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ job_id: "j2" }), { status: 202 }),
    );
    await startConsoleDownload({ addr: "a", url: "http://h/x", destDir: "/data" }, fetchImpl);
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.overwrite).toBe(false);
    expect(body.insecure_tls).toBe(false);
    expect(body.file_name).toBeNull();
  });

  it("throws the engine's refusal", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "The PS5 cannot verify HTTPS certificates." }), {
          status: 400,
        }),
    );
    await expect(
      startConsoleDownload({ addr: "a", url: "https://h/x", destDir: "/data" }, fetchImpl),
    ).rejects.toThrow("cannot verify");
  });
});
