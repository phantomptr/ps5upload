import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return { ...real, call: vi.fn(), callBlob: vi.fn() };
});

import { ApiError, call } from "../api";
import { t } from "../strings";
import { nameEntry } from "../library/Library";
import type { Entry as LibEntry } from "../library/model";
import type { PkgInfo } from "./pkg";
import { nameOffered, PkgDialogView } from "./PkgDialog";
import { PkgNameView, type PkgNameField, type PkgNameState } from "./PkgNameField";
import {
  folderOf,
  nameBlocker,
  nameRoom,
  pendingName,
  pkgNameErrorText,
  readPkgNames,
  renamePkg,
  shareRenameOf,
  suggestName,
  type ConsolePkgNames,
} from "./pkgName";

/** The markup, with the apostrophes React escapes read back. */
const markup = (n: ReactNode) => renderToStaticMarkup(n).replace(/&#x27;/g, "'");

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    const el = n as ReactElement<Record<string, unknown>>;
    out.push(el);
    walk(el.props.children as ReactNode);
  };
  walk(node);
  return out;
}
const byAction = (node: ReactNode, action: string) => elements(node).find((e) => e.props["data-action"] === action);

const NAMES: ConsolePkgNames = {
  platform: "ps5",
  content_id: "UP0000-PPSA01234_00-TESTGAME00000000",
  name: "Rise of the Example",
  default_language: "en-US",
  entries: [
    { key: "en-US", name: "Rise of the Example" },
    { key: "ja-JP", name: "テストゲーム" },
  ],
  other_names: 1,
  refusal: null,
  max_bytes: 127,
  room: { default_name: 40, all_languages: 30, shared: 80, languages: [] },
  writable: true,
};

const INFO: PkgInfo = {
  title: "Rise of the Example",
  title_id: "PPSA01234",
  content_id: NAMES.content_id,
  version: "01.000",
  category: "gd",
  kind: "game",
  platform: "ps5",
  fw: "",
  size: 1000,
  fake: true,
  icon: false,
  installed: false,
  image_mounted: false,
  staged: false,
  installing: false,
};

const fieldOf = (over: Partial<PkgNameState> = {}, apply: () => Promise<boolean> = async () => true): PkgNameField => {
  const state: PkgNameState = { names: NAMES, value: NAMES.name, all: false, busy: false, error: null, ...over };
  return {
    state,
    setValue: vi.fn(),
    setAll: vi.fn(),
    apply: vi.fn(apply),
    blocker: nameBlocker(state.names, state.value, state.all),
    shareRename: shareRenameOf(state.names, state.value, state.all),
  };
};

describe("Name on the PS5: a name from a file or folder name (#1140)", () => {
  it("drops the extension, the title id, version, region and release tags", () => {
    expect(suggestName("/data/pkg/Astro_Bot_[PPSA01234]_v01.000_(USA).pkg")).toBe("Astro Bot");
    expect(suggestName("UP0000-PPSA01234_00-TESTGAME00000000.pkg")).toBe("");
    expect(suggestName("Rise of the Example PPSA01234 v1.02.pkg")).toBe("Rise of the Example");
    expect(suggestName("Rise.of.the.Example.EUR.pkg")).toBe("Rise of the Example");
    expect(suggestName("Game Name (EU) [FPKG] {v1.00}.PKG")).toBe("Game Name");
    expect(suggestName("Spider-Man 2 - 01.000.000.pkg")).toBe("Spider-Man 2");
    expect(suggestName("ゲーム名 [PPSA01234].pkg")).toBe("ゲーム名");
  });

  it("keeps what is part of a name", () => {
    // "Us" is a word here, not a region; a bracket that is not a tag stays
    expect(suggestName("Among Us.pkg")).toBe("Among Us");
    expect(suggestName("Final Fantasy VII (Remake Intergrade).pkg")).toBe("Final Fantasy VII (Remake Intergrade)");
    expect(suggestName("/mnt/usb0/Astro Bot")).toBe("Astro Bot");
  });

  it("offers a folder's name only when it is a game's folder", () => {
    expect(folderOf("/mnt/usb0/Astro Bot/game.pkg")).toBe("Astro Bot");
    expect(folderOf("/data/pkg/game.pkg")).toBe("");
    expect(folderOf("/mnt/usb0/game.pkg")).toBe("");
    expect(folderOf("smb://abc/Games/Astro Bot [PPSA01234]/x.pkg")).toBe("Astro Bot [PPSA01234]");
  });
});

describe("Name on the PS5: what Install does first", () => {
  it("changes nothing for the same name, and every language only when asked", () => {
    expect(pendingName(NAMES, " Rise of the Example ", false)).toBeNull();
    expect(pendingName(NAMES, "Rise of the Example", true)).toEqual({ name: "Rise of the Example", all: true });
    expect(pendingName(NAMES, " Astro Bot ", false)).toEqual({ name: "Astro Bot", all: false });
    expect(pendingName({ ...NAMES, writable: false }, "Astro Bot", false)).toBeNull();
    expect(pendingName({ ...NAMES, refusal: { code: "retail", reason: "x" } }, "Astro Bot", false)).toBeNull();
    expect(pendingName(null, "Astro Bot", false)).toBeNull();
  });

  it("counts the room in bytes, as the helper does, for one name or every language", () => {
    expect(nameRoom(NAMES, "abc", false)).toEqual({ limit: 40, left: 37 });
    expect(nameRoom(NAMES, "abc", true)).toEqual({ limit: 30, left: 27 });
    // ゲ is three bytes
    expect(nameRoom(NAMES, "ゲ".repeat(14), false)?.left).toBe(-2);
    expect(nameBlocker(NAMES, "ゲ".repeat(14), false)).toBe(t("cw_pkg_name_too_long", { limit: 40, count: 2 }));
    expect(nameBlocker(NAMES, "   ", false)).toBe(t("cw_pkg_name_empty"));
    expect(nameBlocker(NAMES, "ok", false)).toBeNull();
  });

  it("reads and renames through the helper's routes", async () => {
    vi.mocked(call).mockResolvedValueOnce(NAMES);
    await expect(readPkgNames("/data/pkg/a.pkg")).resolves.toEqual(NAMES);
    expect(call).toHaveBeenLastCalledWith("/api/pkg/name", { path: "/data/pkg/a.pkg" });
    vi.mocked(call).mockResolvedValueOnce({ previous: "a", name: "b", changed: 1, written_bytes: 10 });
    await renamePkg("/data/pkg/a.pkg", "b", true);
    expect(call).toHaveBeenLastCalledWith("/api/pkg/rename", { path: "/data/pkg/a.pkg", name: "b", all_languages: true });
    vi.mocked(call).mockResolvedValueOnce({ previous: "a", name: "b", changed: 1, written_bytes: 10 });
    await renamePkg("/data/pkg/a.pkg", "b", false);
    expect(call).toHaveBeenLastCalledWith("/api/pkg/rename", { path: "/data/pkg/a.pkg", name: "b" });
  });

  it("says why a rename was refused", () => {
    const none = () => null;
    expect(pkgNameErrorText(new ApiError(409, "pkg_name_busy"), none)).toBe(t("cw_pkg_name_busy"));
    expect(pkgNameErrorText(new ApiError(409, "pkg_name_read_only"), none)).toBe(t("cw_pkg_name_read_only"));
    expect(pkgNameErrorText(new ApiError(400, "pkg_name_share"), none)).toBe(t("cw_pkg_name_share"));
    expect(pkgNameErrorText(new ApiError(400, "pkg_name_refused", { error: "pkg_name_refused", detail: "too long" }), none)).toBe(
      t("cw_pkg_name_failed", { reason: "too long" }),
    );
  });
});

describe("Name on the PS5 in Files' package preview", () => {
  it("is offered for a fake PS5 package, an update too (#1318)", () => {
    expect(nameOffered(INFO)).toBe(true);
    expect(nameOffered({ ...INFO, kind: "patch" })).toBe(true);
    expect(nameOffered({ ...INFO, fake: false })).toBe(false);
    // a PS4 package (#1170): reading it tells whether its name can change
    expect(nameOffered({ ...INFO, platform: "ps4", fake: false })).toBe(true);
    expect(nameOffered({ ...INFO, platform: "ps4", kind: "patch" })).toBe(true);
  });

  it("shows the name, the file's and the folder's name to use, and the room", () => {
    const html = markup(
      <PkgDialogView
        name="Astro_Bot_[PPSA01234].pkg"
        path="/mnt/usb0/Astro Bot Folder/Astro_Bot_[PPSA01234].pkg"
        state={{ info: INFO }}
        icon={null}
        busy={false}
        nameField={fieldOf({ value: "Astro" })}
        onInstall={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain(t("cw_pkg_name_title"));
    expect(html).toContain('value="Astro"');
    expect(html).toContain(t("cw_pkg_name_use_file"));
    expect(html).toContain("Astro Bot");
    expect(html).toContain(t("cw_pkg_name_use_folder"));
    expect(html).toContain("Astro Bot Folder");
    expect(html).toContain(t("cw_pkg_name_left", { count: 35 }));
    expect(html).toContain(t("cw_pkg_name_all", { count: 1 }));
  });

  it("changes the name before the install starts, and not at all when it fails", async () => {
    const onInstall = vi.fn();
    const ok = fieldOf({ value: "Astro Bot" });
    const view = PkgDialogView({ name: "a.pkg", path: "/data/a.pkg", state: { info: INFO }, icon: null, busy: false, nameField: ok, onInstall, onClose: () => undefined });
    (byAction(view, "pkg-install")!.props.onClick as () => void)();
    expect(ok.apply).toHaveBeenCalled();
    expect(onInstall).not.toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    expect(onInstall).toHaveBeenCalledWith(false, INFO);

    const onInstall2 = vi.fn();
    const failed = fieldOf({ value: "Astro Bot" }, async () => false);
    const v2 = PkgDialogView({ name: "a.pkg", path: "/data/a.pkg", state: { info: INFO }, icon: null, busy: false, nameField: failed, onInstall: onInstall2, onClose: () => undefined });
    (byAction(v2, "pkg-install")!.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(onInstall2).not.toHaveBeenCalled();
  });

  it("after a failed change offers to install with the name it has", () => {
    const onInstall = vi.fn();
    const field = fieldOf({ value: "Astro Bot", error: t("cw_pkg_name_busy") });
    const view = PkgDialogView({ name: "a.pkg", path: "/data/a.pkg", state: { info: INFO }, icon: null, busy: false, nameField: field, onInstall, onClose: () => undefined });
    expect(markup(view)).toContain(t("cw_pkg_name_busy"));
    (byAction(view, "pkg-install-as-is")!.props.onClick as () => void)();
    expect(onInstall).toHaveBeenCalledWith(false, INFO);
    expect(field.apply).not.toHaveBeenCalled();
  });

  it("holds Install while the name does not fit", () => {
    const view = PkgDialogView({
      name: "a.pkg",
      path: "/data/a.pkg",
      state: { info: INFO },
      icon: null,
      busy: false,
      nameField: fieldOf({ value: "x".repeat(41) }),
      onInstall: () => undefined,
      onClose: () => undefined,
    });
    expect(byAction(view, "pkg-install")!.props.disabled).toBe(true);
    expect(markup(view)).toContain(t("cw_pkg_name_too_long", { limit: 40, count: 1 }));
  });

  it("says why a package's name can't be changed, and leaves Install as it is", () => {
    const retail = markup(
      <PkgNameView path="/data/a.pkg" field={fieldOf({ names: { ...NAMES, refusal: { code: "retail", reason: "x" } } })} />,
    );
    expect(retail).toContain(t("cw_pkg_name_retail"));
    expect(retail).not.toContain("<input");
    const ro = markup(<PkgNameView path="/mnt/usb0/a.pkg" field={fieldOf({ names: { ...NAMES, writable: false } })} />);
    expect(ro).toContain(t("cw_pkg_name_read_only"));
    // a delta update has no name of its own: nothing shown
    expect(markup(<PkgNameView path="/data/a.pkg" field={fieldOf({ names: { ...NAMES, refusal: { code: "patch", reason: "x" } } })} />)).toBe("");
  });
});

describe("Name on the PS5 in the Library's Install confirm", () => {
  const lib = (over: Partial<LibEntry>): LibEntry =>
    ({
      kind: "pkg",
      path: "/data/pkg/a.pkg",
      name: "a.pkg",
      title: "A",
      title_id: "PPSA01234",
      content_id: "",
      version: "01.000",
      type: "game",
      platform: "ps5",
      fw: "",
      sdk: "",
      backport: false,
      fake: true,
      size: 1,
      icon: "",
      meta: "",
      key: "k",
      source: "console",
      sourceName: "",
      at: "/data/pkg/a.pkg",
      ...over,
    }) as LibEntry;

  it("names the game's package, not its update or an official one", () => {
    const game = lib({ key: "g" });
    const update = lib({ key: "u", type: "patch" });
    expect(nameEntry([game, update])?.key).toBe("g");
    expect(nameEntry([update, game])?.key).toBe("g");
    // alone, an update's own name (#1318)
    expect(nameEntry([update])?.key).toBe(update.key);
    expect(nameEntry([lib({ fake: false })])).toBeNull();
    expect(nameEntry([lib({ fake: false, platform: "ps4" })])).not.toBeNull();
    expect(nameEntry([lib({ fake: false, platform: "ps4", type: "patch" })])).not.toBeNull();
    expect(nameEntry([lib({ kind: "folder" })])).toBeNull();
  });

  it("a package on a share whose names could not be read says it keeps its name; nothing while they are read", () => {
    const html = markup(<PkgNameView path="smb://abc/Games/a.pkg" field={fieldOf({ names: null, unread: true })} />);
    expect(html).toContain(t("cw_pkg_name_share"));
    expect(html).not.toContain("<input");
    expect(markup(<PkgNameView path="smb://abc/Games/a.pkg" field={fieldOf({ names: null })} />)).toBe("");
  });

  it("a package on a share (#1140): the field, saying the file there stays as it is; Install carries the name", () => {
    const share: ConsolePkgNames = { ...NAMES, writable: true, on_share: true };
    const html = markup(<PkgNameView path="smb://abc/Games/Astro_Bot.pkg" field={fieldOf({ names: share, value: "Astro Bot" })} />);
    expect(html).toContain("<input");
    expect(html).toContain(t("cw_pkg_name_share_hint"));
    expect(html).not.toContain(t("cw_pkg_name_hint"));
    expect(shareRenameOf(share, " Astro Bot ", false)).toEqual({ name: "Astro Bot", all: false });
    expect(shareRenameOf(share, "Astro Bot", true)).toEqual({ name: "Astro Bot", all: true });
    expect(shareRenameOf(share, share.name, false)).toBeNull(); // unchanged: nothing carried
    expect(shareRenameOf({ ...share, refusal: { code: "retail", reason: "x" } }, "Astro Bot", false)).toBeNull();
    expect(shareRenameOf(NAMES, "Astro Bot", false)).toBeNull(); // on the console: renamed in place instead
    expect(fieldOf({ names: share, value: "Astro Bot" }).shareRename).toEqual({ name: "Astro Bot", all: false });
  });
});
