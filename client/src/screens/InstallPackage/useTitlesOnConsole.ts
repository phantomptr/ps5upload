import { useEffect, useRef, useState } from "react";

import {
  appInfoDetails,
  pkgInstalledInventory,
  type ExternalPkg,
  type PkgConsoleMetadata,
} from "../../api/ps5";
import { transferAddr } from "../../lib/addr";
import { addonLabelOf, type TitleOnConsole } from "../../lib/pkgInstallState";

/**
 * What the console has of each title among scanned packages: whether the game is there and its
 * version (its appinfo.db row), and, for a title with an add-on package among them, its installed
 * add-ons. One title at a time, after the headers name the titles; `refresh(titleId)` reads one
 * again (after an install).
 */
export function useTitlesOnConsole(
  host: string,
  pkgs: ExternalPkg[],
  meta: Record<string, PkgConsoleMetadata>,
): { titles: Record<string, TitleOnConsole>; refresh: (titleId: string) => void } {
  const [titles, setTitles] = useState<Record<string, TitleOnConsole>>({});
  const [again, setAgain] = useState(0);
  const done = useRef<Set<string>>(new Set());
  // The console the reads under way are for. A read is never dropped because another header
  // came in (the effect runs again on each): it was marked done when it started, so dropping it
  // left its rows without a state for good. Only a different console drops it.
  const forHost = useRef(host);

  // A new console reads everything again.
  useEffect(() => {
    forHost.current = host;
    done.current = new Set();
    setTitles({});
  }, [host]);

  useEffect(() => {
    if (!host.trim()) return;
    const want = new Map<string, boolean>();
    for (const p of pkgs) {
      const id = (meta[p.path]?.titleId || p.titleId || "").toUpperCase();
      if (!id) continue;
      const addon = (meta[p.path]?.category ?? "").toLowerCase() === "ac";
      want.set(id, (want.get(id) ?? false) || addon);
    }
    void (async () => {
      for (const [id, addons] of want) {
        if (forHost.current !== host) return;
        const key = `${id}|${addons ? 1 : 0}`;
        if (done.current.has(key)) continue;
        done.current.add(key);
        const app = await appInfoDetails(transferAddr(host), id);
        let dlcLabels: string[] | null = null;
        if (addons) {
          try {
            const inv = await pkgInstalledInventory(transferAddr(host), id);
            dlcLabels = inv
              .filter((a) => a.kind === "dlc")
              .map((a) => addonLabelOf(a.contentId) || (/\/user\/addcont\/[^/]+\/([^/]+)\//.exec(a.path)?.[1] ?? ""))
              .filter(Boolean);
          } catch {
            dlcLabels = null;
          }
        }
        if (forHost.current !== host) return;
        setTitles((prev) => ({
          ...prev,
          [id]: {
            // No appinfo.db row: not installed. No answer at all: not known.
            installed: app ? !!(app.version || app.contentId) : null,
            version: app?.version ?? null,
            dlcLabels,
          },
        }));
      }
    })();
  }, [host, pkgs, meta, again]);

  const refresh = (titleId: string) => {
    const id = titleId.toUpperCase();
    for (const k of [...done.current]) if (k.startsWith(`${id}|`)) done.current.delete(k);
    setAgain((n) => n + 1);
  };
  return { titles, refresh };
}
