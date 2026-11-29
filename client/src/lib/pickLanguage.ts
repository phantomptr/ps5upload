// The one language matcher: the app, the web UI, the join / pad / rooms pages and the console
// page (Minion) all pick their first-use language here. No imports, so every page can carry it.
// The website (site/*.html, no build step) has the same rules written inline; pickLanguage.test.ts
// runs those copies against this one.

/**
 * The shipped language for a device's preference list (`navigator.languages`, an OS locale):
 * the first tag that has a match wins, so an unknown language moves on to the next entry.
 * A match is the exact code in any case ("zh-tw", "pt_BR"), then Chinese by script, else by
 * region (Hant, or TW / HK / MO, go to zh-TW; Hans, CN, SG and bare zh to zh-CN; the script wins
 * over the region), then the bare primary code (en-GB to en), then the first shipped code with
 * the same primary language (pt-PT to pt-BR). "en" when nothing matches.
 */
export function pickLanguage<C extends string>(
  tags: readonly (string | null | undefined)[],
  have: readonly C[],
): C | "en" {
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    // "de_DE.UTF-8" and "sr@latin" (OS locales) are read as "de-DE" and "sr".
    const lower = tag.trim().toLowerCase().split(/[.@]/)[0].replace(/_/g, "-");
    if (!lower || lower === "c" || lower === "posix" || lower === "*") continue;
    const exact = have.find((c) => c.toLowerCase() === lower);
    if (exact) return exact;
    const parts = lower.split("-");
    const primary = parts[0];
    if (primary === "zh") {
      let traditional = parts.some((p) => p === "tw" || p === "hk" || p === "mo");
      if (parts.includes("hant")) traditional = true;
      else if (parts.includes("hans")) traditional = false;
      const zh = have.find((c) => c === (traditional ? "zh-TW" : "zh-CN"));
      if (zh) return zh;
    }
    const bare = have.find((c) => c.toLowerCase() === primary);
    if (bare) return bare;
    const same = have.find((c) => c.toLowerCase().split("-")[0] === primary);
    if (same) return same;
  }
  return "en";
}

/** The device's languages, most wanted first: `navigator.languages`, then `navigator.language`. */
export function deviceLanguages(
  nav: { languages?: readonly string[]; language?: string } | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator,
): string[] {
  if (!nav) return [];
  const out: string[] = [];
  for (const tag of [...(nav.languages ?? []), nav.language]) {
    if (typeof tag === "string" && tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** A saved choice that is still a shipped language wins; else the device's list decides. */
export function firstUseLanguage<C extends string>(
  saved: string | null | undefined,
  have: readonly C[],
  tags: readonly (string | null | undefined)[] = deviceLanguages(),
): C | "en" {
  const kept = saved ? have.find((c) => c === saved) : undefined;
  return kept ?? pickLanguage(tags, have);
}
