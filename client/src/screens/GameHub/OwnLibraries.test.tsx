import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  addOwnLibrary,
  hasOwnLibraries,
  lookAtOwnLibrary,
  ownLibraries,
  ownLibraryReason,
  type OwnLibraries,
} from "../../api/ownLibraries";
import type { Translator } from "../../state/lang";
import { ownLibrariesBlocked, OwnLibrariesView, ownLibraryError, ownLibraryQuestion } from "./OwnLibraries";

const tr: Translator = (key: string, vars?: Record<string, string | number> | string, fallback?: string) => {
  let s = (typeof vars === "string" ? vars : fallback) ?? key;
  if (typeof vars === "object") for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
  return s;
};
const LIB = "libScePsmlMfsr2b.sprx";
const can = (p: Partial<OwnLibraries> = {}): OwnLibraries => ({ supported: true, reason: null, libraries: [], ...p });
const row = (p = {}) => ({ name: LIB, size: 2048, replaced: false, changed: false, ...p });
const view = (p: Partial<Parameters<typeof OwnLibrariesView>[0]> = {}) =>
  renderToStaticMarkup(
    <OwnLibrariesView
      tr={tr}
      open
      state={can()}
      busy={null}
      running={false}
      error={null}
      done={null}
      onChoose={vi.fn()}
      onRemove={vi.fn()}
      {...p}
    />,
  );
/** The opening tag of the Choose file button. */
const choose = (html: string) => html.match(/<button[^>]*data-testid="own-libraries-choose"[^>]*>/)?.[0];

afterEach(() => vi.unstubAllGlobals());

describe("a system library of the person's own", () => {
  it("says that the file is theirs to bring and that it is not tried yet", () => {
    const html = view();
    expect(html).toContain("It has to be your own file");
    expect(html).toContain("Not tried with a real game yet");
    expect(choose(html)).not.toContain('disabled=""');
  });

  it("is not offered while the game runs, and Remove isn't either", () => {
    const html = view({ running: true, state: can({ libraries: [row()] }) });
    expect(choose(html)).toContain('disabled=""');
    expect(html).toContain("This game is running. Close it first.");
    expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
  });

  it("says why a package, a disk image and the rest can't take one", () => {
    const why = (reason: string) => ownLibrariesBlocked(tr, { supported: false, reason, libraries: [] });
    expect(why("package")).toContain("installed from a package");
    expect(why("image")).toContain("disk image");
    expect(why("other_folder")).toContain("ShadowMount+");
    expect(why("not_a_folder")).toContain("play from a folder");
    expect(ownLibrariesBlocked(tr, can())).toBeNull();
    const html = view({ state: { supported: false, reason: "package", libraries: [] } });
    expect(html).toContain("own-libraries-blocked");
    expect(choose(html)).toBeUndefined();
  });

  it("closed, shows only what was added, and nothing when nothing was", () => {
    expect(view({ open: false })).toBe("");
    const html = view({ open: false, state: can({ libraries: [row({ changed: true })] }) });
    expect(html).toContain("Libraries you added");
    expect(html).toContain(LIB);
    expect(html).toContain("was changed after you added it");
    expect(choose(html)).toBeUndefined();
  });

  it("asks with what the look found", () => {
    const q = (asks: "yes" | "no" | "unknown", exists = false) => ownLibraryQuestion(tr, { name: LIB, asks, exists });
    expect(q("yes")).toBe(`This game asks for ${LIB}.`);
    expect(q("no")).toContain("so it probably changes nothing");
    expect(q("unknown")).toContain("Could not check");
    expect(q("yes", true)).toContain("It's kept, and Remove puts it back.");
  });
});

describe("the engine's answers", () => {
  const answer = (status: number, body: unknown) => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    });
    return calls;
  };
  const file = new File(["x"], LIB);

  it("looks first, and adds only when told", async () => {
    const calls = answer(200, { name: LIB, exists: true, added: false, asks: "no" });
    expect(await lookAtOwnLibrary("192.168.1.50", "PPSA01234", file)).toEqual({ name: LIB, exists: true, asks: "no" });
    expect(calls[0].url).not.toContain("confirm");
    await addOwnLibrary("192.168.1.50", "PPSA01234", file, true);
    expect(calls[1].url).toContain("confirm=1&replace=1");
    expect(calls[1].init.body).toBe(file);
  });

  it("an answer without a verdict is could-not-check", async () => {
    answer(200, { name: LIB });
    expect((await lookAtOwnLibrary("192.168.1.50", "PPSA01234", file)).asks).toBe("unknown");
  });

  it("words a refusal by its reason", async () => {
    answer(409, { error: "the game is running", reason: "running" });
    const e = await ownLibraries("192.168.1.50", "PPSA01234").catch((x: unknown) => x);
    expect(ownLibraryReason(e)).toBe("running");
    expect(ownLibraryError(tr, e, LIB)).toBe("This game is running. Close it first.");
    const of = (reason: string) => ownLibraryError(tr, Object.assign(new Error("x"), { reason }), LIB);
    for (const bad of ["bad_name", "not_a_library", "too_large"]) expect(of(bad)).toContain("can't be used");
    expect(of("changed")).toContain("Undo that first");
    expect(of("image")).toContain("disk image");
  });

  it("holds a backport up only for libraries it can see", async () => {
    answer(200, { supported: true, libraries: [row()] });
    expect(await hasOwnLibraries("192.168.1.50", "PPSA01234")).toBe(true);
    answer(502, { error: "no answer", reason: "console" });
    expect(await hasOwnLibraries("192.168.1.50", "PPSA01234")).toBe(false);
  });
});
