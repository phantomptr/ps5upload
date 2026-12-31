import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));

import { archivePasswordsApi, NoArchivePasswords } from "./archivePasswords";

const list = { count: 1, max: 50, kept: true, passwords: [{ id: "a1", length: 12, ends_with: "m", added_at_ms: 5 }] };
const sent: { url: string; method: string; body: unknown }[] = [];
const answers = (status: number, body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(body), { status });
    }),
  );
afterEach(() => {
  vi.unstubAllGlobals();
  sent.length = 0;
});

describe("the engine's saved archive passwords, asked for", () => {
  it("lists, adds, removes one and removes all, each with the list as the answer", async () => {
    answers(200, list);
    expect(await archivePasswordsApi.list()).toEqual(list);
    await archivePasswordsApi.add("open sesame");
    await archivePasswordsApi.add("open sesame", "/dl/Game.part1.rar");
    await archivePasswordsApi.remove("a1");
    await archivePasswordsApi.clear();
    expect(sent).toEqual([
      { url: "http://engine/api/archive-passwords", method: "GET", body: undefined },
      { url: "http://engine/api/archive-passwords", method: "POST", body: { password: "open sesame" } },
      {
        url: "http://engine/api/archive-passwords",
        method: "POST",
        body: { password: "open sesame", archive_path: "/dl/Game.part1.rar" },
      },
      { url: "http://engine/api/archive-passwords/a1", method: "DELETE", body: undefined },
      { url: "http://engine/api/archive-passwords", method: "DELETE", body: undefined },
    ]);
  });

  it("takes an answer without the list for an engine that keeps none", async () => {
    answers(200, {});
    await expect(archivePasswordsApi.list()).rejects.toBeInstanceOf(NoArchivePasswords);
  });

  it("knows an engine from before the list, and says what a newer one refused", async () => {
    answers(404, { error: "no such route: /api/archive-passwords", code: "not_found" });
    await expect(archivePasswordsApi.list()).rejects.toBeInstanceOf(NoArchivePasswords);
    answers(404, { error: "no saved password of that id", code: "no_such_password" });
    const gone = await archivePasswordsApi.remove("zz").catch((e: unknown) => e);
    expect(gone).not.toBeInstanceOf(NoArchivePasswords);
    answers(409, { error: "50 passwords are saved already: remove one first", code: "archive_passwords_full" });
    await expect(archivePasswordsApi.add("one more")).rejects.toThrow("remove one first");
    answers(422, { error: "that password does not open the archive: it was not saved", code: "rar_password_wrong" });
    await expect(archivePasswordsApi.add("typo", "/dl/G.rar")).rejects.toThrow("was not saved");
  });
});
