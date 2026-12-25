import { describe, expect, it, vi } from "vitest";

import { PayloadSourceError, type PayloadSource } from "../../api/payloadSources";
import en from "../../i18n/locales/en";
import type { Translator } from "../../state/lang";
import {
  NP_FAKE_SIGNIN_FILE,
  NpFetchError,
  fetchNpFakeSignin,
  isPs5Build,
  npBuildHere,
  npFetchErrorText,
  signInCopy,
  versionOk,
  type NpBuild,
  type NpFetchDeps,
} from "./npFetch";
import { NP_FAKE_SIGNIN_PAGE, NP_FAKE_SIGNIN_RELEASES } from "./npSignIn";

const tr = ((key: string, a?: unknown, b?: unknown) => {
  const vars = typeof a === "object" && a ? (a as Record<string, string>) : {};
  const raw = (en as Record<string, string>)[key] ?? (typeof b === "string" ? b : key);
  return raw.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}) as Translator;

const ID = "custom-0123456789ab";

function source(over: Partial<PayloadSource> = {}): PayloadSource {
  return {
    id: ID,
    name: "np-fake-signin",
    kind: "gitea",
    project_url: NP_FAKE_SIGNIN_PAGE,
    owner: "earthonion",
    repo: "np-fake-signin",
    file_name: NP_FAKE_SIGNIN_FILE,
    file_pattern: NP_FAKE_SIGNIN_FILE,
    update_available: false,
    ...over,
  };
}

const have = (tag: string, file = NP_FAKE_SIGNIN_FILE) => ({
  tag,
  file_name: file,
  size: 100_000,
  sha256: "ab".repeat(32),
  published_at: "2026-10-02T00:58:43Z",
  downloaded_at: 1,
  checksum: "none",
  path: `/data/payloads/${ID}/${file}`,
});

const latest = (tag: string) => ({
  tag,
  release_name: tag,
  file_name: NP_FAKE_SIGNIN_FILE,
  size: 100_000,
  published_at: "",
  prerelease: false,
  html_url: "",
});

function deps(over: Partial<NpFetchDeps> = {}): NpFetchDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    list: vi.fn(async (check: boolean) => {
      calls.push(`list:${check}`);
      return [];
    }),
    add: vi.fn(async (url: string, file: string) => {
      calls.push(`add:${url}:${file}`);
      return source();
    }),
    download: vi.fn(async (id: string) => {
      calls.push(`download:${id}`);
      return source({ have: have("v1.4"), latest: latest("v1.4") });
    }),
    ...over,
  };
}

describe("Sign in gets np-fake-signin from its project", () => {
  it("adds the project as the user's own source the first time, with the PS5 file, and downloads", async () => {
    const d = deps();
    const b = await fetchNpFakeSignin(d);
    expect(d.calls).toEqual(["list:true", `add:${NP_FAKE_SIGNIN_PAGE}:${NP_FAKE_SIGNIN_FILE}`, `download:${ID}`]);
    expect(b).toMatchObject({ tag: "v1.4", fileName: NP_FAKE_SIGNIN_FILE, stale: false });
    expect(b.path).toContain(NP_FAKE_SIGNIN_FILE);
  });

  it("sends the copy already here when it is the newest release: no download", async () => {
    const d = deps({ list: async () => [source({ have: have("v1.4"), latest: latest("v1.4") })] });
    const b = await fetchNpFakeSignin(d);
    expect(d.download).not.toHaveBeenCalled();
    expect(d.add).not.toHaveBeenCalled();
    expect(b.tag).toBe("v1.4");
  });

  it("downloads when the project has a newer release", async () => {
    const d = deps({
      list: async () => [source({ have: have("v1.4"), latest: latest("v1.5"), update_available: true })],
      download: async () => source({ have: have("v1.5"), latest: latest("v1.5") }),
    });
    expect((await fetchNpFakeSignin(d)).tag).toBe("v1.5");
  });

  it("matches the project whatever case or trailing slash the user added it with", async () => {
    const d = deps({
      list: async () => [
        source({ project_url: `${NP_FAKE_SIGNIN_PAGE.toUpperCase()}/`, have: have("v1.4"), latest: latest("v1.4") }),
      ],
    });
    await fetchNpFakeSignin(d);
    expect(d.add).not.toHaveBeenCalled();
  });

  it("switches a source the user set to the PS4 build over to the PS5 one", async () => {
    const d = deps({
      list: async () => [source({ file_name: "np-fake-signin-ps4.elf", have: have("v1.4", "np-fake-signin-ps4.elf") })],
    });
    const b = await fetchNpFakeSignin(d);
    expect(d.add).toHaveBeenCalledWith(NP_FAKE_SIGNIN_PAGE, NP_FAKE_SIGNIN_FILE);
    expect(b.fileName).toBe(NP_FAKE_SIGNIN_FILE);
  });

  it("offline with a PS5 copy here: sends that copy, marked stale", async () => {
    const d = deps({
      list: async () => [source({ have: have("v1.4"), error: { code: "unreachable", message: "no route" } })],
      download: async () => {
        throw new PayloadSourceError({ code: "unreachable", message: "git host unreachable" });
      },
    });
    expect(await fetchNpFakeSignin(d)).toMatchObject({ tag: "v1.4", stale: true });
  });

  it("offline with nothing here: a fetch error with the engine's words, for the screen to show", async () => {
    const d = deps({
      download: async () => {
        throw new PayloadSourceError({ code: "rate_limited", message: "the host asked to wait" });
      },
    });
    const e = await fetchNpFakeSignin(d).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(NpFetchError);
    expect((e as NpFetchError).why).toBe("fetch");
    expect(npFetchErrorText(tr, e)).toContain("the host asked to wait");
    expect(npFetchErrorText(tr, e)).toContain("Use a file instead…");
  });

  it("a host that lets only a browser download it says how to get the file by hand (#1112)", () => {
    const e = new NpFetchError(
      "fetch",
      "git.etawen.dev refused the download of np-fake-signin-ps5.elf (HTTP 403): its page may only let a web browser download it. Download it there in a browser and use that file instead.",
    );
    const text = npFetchErrorText(tr, e);
    expect(text).toContain("only lets a web browser");
    expect(text).toContain(NP_FAKE_SIGNIN_RELEASES);
    expect(text).toContain("np-fake-signin-ps5.elf");
    expect(text).toContain("Use a file instead…");
    expect(text).not.toContain("internet connection");
  });

  it("refuses a release older than 1.4 (older copies crashed on the PS5)", async () => {
    const d = deps({ download: async () => source({ have: have("v1.1"), latest: latest("v1.1") }) });
    const e = await fetchNpFakeSignin(d).catch((x: unknown) => x);
    expect((e as NpFetchError).why).toBe("old");
    expect(npFetchErrorText(tr, e)).toContain("v1.1");
    expect(npFetchErrorText(tr, e)).toContain("1.4 or later");
  });

  it("shows the version already here without asking the network", async () => {
    const list = vi.fn(async () => [source({ have: have("v1.4") })]);
    expect(await npBuildHere(deps({ list }))).toMatchObject({ tag: "v1.4" });
    expect(list).toHaveBeenCalledWith(false);
    expect(await npBuildHere(deps())).toBeNull();
  });
});

describe("which copy Sign in sends", () => {
  const build: NpBuild = { path: "/x/np-fake-signin-ps5.elf", tag: "v1.4", fileName: NP_FAKE_SIGNIN_FILE, sha256: "", stale: false };

  it("the project's build by default, never asking for a file", async () => {
    const pick = vi.fn(async () => "/picked.elf");
    expect(await signInCopy("project", { fetch: async () => build, pick })).toEqual({
      path: build.path,
      build,
      from: "project",
    });
    expect(pick).not.toHaveBeenCalled();
  });

  it("Use a file instead… sends the picked file, with no version", async () => {
    const fetch = vi.fn(async () => build);
    expect(await signInCopy("file", { fetch, pick: async () => "/picked.elf" })).toEqual({
      path: "/picked.elf",
      build: null,
      from: "file",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await signInCopy("file", { fetch, pick: async () => null })).toBeNull();
  });

  it("a failed fetch is thrown for the screen to word", async () => {
    await expect(
      signInCopy("project", {
        fetch: async () => {
          throw new NpFetchError("fetch", "offline");
        },
        pick: async () => null,
      }),
    ).rejects.toBeInstanceOf(NpFetchError);
  });
});

describe("version and file checks", () => {
  it("1.4 and later pass", () => {
    expect(versionOk("v1.4")).toBe(true);
    expect(versionOk("1.4.0")).toBe(true);
    expect(versionOk("v1.10")).toBe(true);
    expect(versionOk("v2")).toBe(true);
    expect(versionOk("v1.3")).toBe(false);
    expect(versionOk("v1.1")).toBe(false);
    expect(versionOk("latest")).toBe(true);
  });

  it("the PS5 build by name, never the PS4 one", () => {
    expect(isPs5Build("np-fake-signin-ps5.elf")).toBe(true);
    expect(isPs5Build("np-fake-signin-ps4.elf")).toBe(false);
    expect(isPs5Build("np-fake-signin.elf")).toBe(false);
  });
});

describe("the web UI's fetch errors (#1290)", () => {
  it("never point at the desktop-only file button as if it were here", () => {
    const text = npFetchErrorText(tr, new Error("HTTP 403"), false);
    expect(text).toContain("desktop app");
    expect(text).toContain("HTTP 403");
    expect(text).not.toMatch(/then press Use a file instead… and pick/);
  });
});

