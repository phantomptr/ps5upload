// "Choose an update file…" on a game's page: whether the package picked is for this game, and
// what it would be queued as.
import type { CollectionOffer } from "../../api/collection";
import { compareVersions } from "../../lib/versionNumbers";

/** What `pkg_metadata_split` reads off a package's header. */
export interface PickedHeader {
  head?: {
    content_id?: string;
    title?: string;
    title_id?: string;
    category?: string;
    app_ver?: string;
  };
  total_size?: number;
}

export type PickedPackage =
  | { ok: true; offer: CollectionOffer }
  /** Another game's: which one ("" when the file does not say). */
  | { ok: false; why: "other-game"; name: string }
  /** The game itself, not an update or add-on of it. */
  | { ok: false; why: "base" }
  /** An update the PS5 has already, or has a newer one than. */
  | { ok: false; why: "not-newer"; version: string; have: string };

/** `consoleVersion`: the game's version on the PS5, null when it isn't there or isn't known. */
export function judgePicked(
  path: string,
  meta: PickedHeader,
  titleId: string,
  consoleVersion: string | null,
): PickedPackage {
  const h = meta.head ?? {};
  const contentId = (h.content_id ?? "").trim();
  const id = ((h.title_id ?? "").trim() || contentId.slice(7, 16)).toUpperCase();
  if (id !== titleId.toUpperCase())
    return { ok: false, why: "other-game", name: [h.title?.trim(), id].filter(Boolean).join(" · ") };
  const category = (h.category ?? "").toLowerCase();
  if (category !== "gp" && category !== "ac") return { ok: false, why: "base" };
  const version = h.app_ver ?? "";
  if (category === "gp" && consoleVersion && version && compareVersions(version, consoleVersion) <= 0)
    return { ok: false, why: "not-newer", version, have: consoleVersion };
  return {
    ok: true,
    offer: {
      path,
      name: path.split(/[\\/]/).pop() || path,
      version,
      content_id: contentId,
      title: h.title?.trim() ?? "",
      size_bytes: meta.total_size ?? 0,
      category,
    },
  };
}
