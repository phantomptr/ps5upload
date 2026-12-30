import { useEffect, useMemo, useState } from "react";
import { Gamepad2 } from "lucide-react";

import { appsInstalled, type InstalledTitle } from "../../api/ps5";
import { Button, Callout } from "../../components";
import { playFor, useTrackedPlay } from "../../lib/trackedPlay";
import { useTr } from "../../state/lang";
import type { CleanupItem } from "../../api/cleanup";
import { hostOf } from "../../lib/addr";
import { usePartsRun } from "../../state/partsRun";
import { GameSpace } from "./GameSpace";
import { usePlayTimeStore } from "../../state/playTime";

/** The installed titles never seen running: Installed Apps' "Only not-seen-playing" list (no
 *  play recorded by the console's tracker, or by this app when the console has none). */
export function notPlayedTitles(
  titles: readonly InstalledTitle[],
  secondsOf: (titleId: string) => number | undefined,
): InstalledTitle[] {
  return titles.filter((t) => !t.system && (secondsOf(t.titleId) ?? 0) === 0);
}

/**
 * Clean up's pointer at the other big space-taker: the installed games, and how many nobody plays.
 * The list it opens says what each takes, part by part, and when it was last played; parts of it can
 * be ticked and removed there (GameSpace).
 */
export function NotPlayedCard({
  host,
  scan,
  disabled,
  onRemoved,
}: {
  host: string;
  /** Clean up's finished scan; null while it runs. */
  scan: { id: number; items: readonly CleanupItem[]; cut?: boolean } | null;
  disabled: boolean;
  onRemoved: () => void;
}) {
  const tr = useTr();
  // A removal still going on is shown again on the way back here.
  const [open, setOpen] = useState(() => usePartsRun.getState().running && usePartsRun.getState().host === hostOf(host));
  const [tick, setTick] = useState(0);
  const playByHost = usePlayTimeStore((s) => s.byHost);
  const lastSeenByHost = usePlayTimeStore((s) => s.lastSeenByHost);
  const tracked = useTrackedPlay(host);
  const [list, setList] = useState<{ host: string; titles: InstalledTitle[]; whole: boolean } | null>(null);
  // Never another console's list: parts of it can be removed.
  const titles = list?.host === host ? list.titles : null;

  useEffect(() => {
    if (!host) return;
    let cancelled = false;
    appsInstalled(host)
      .then((r) => {
        if (!cancelled) setList({ host, titles: r.titles, whole: !r.incomplete });
      })
      .catch(() => {
        // No list, no card: Installed Apps says why when it is opened.
      });
    return () => {
      cancelled = true;
    };
  }, [host, tick]);

  const count = useMemo(
    () =>
      titles
        ? notPlayedTitles(titles, (id) => playFor(tracked, { byHost: playByHost, lastSeenByHost }, host, id).seconds)
            .length
        : 0,
    [titles, tracked, playByHost, lastSeenByHost, host],
  );
  const games = useMemo(() => (titles ?? []).filter((t) => !t.system), [titles]);
  if (!titles) return null;
  return (
    <Callout
      tone="info"
      title={
        count > 0
          ? tr("cleanup_not_played_title", { count }, `${count} installed games or apps were never seen running`)
          : tr("cleanup_games_title", { count: games.length }, "Installed games: {count}")
      }
    >
      <div className="flex flex-wrap items-center gap-3">
        <span>
          {tr(
            "cleanup_not_played_body",
            undefined,
            "Games and homebrew you never play are often the biggest things on the drive. Review them and uninstall the ones you don't need.",
          )}
        </span>
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<Gamepad2 size={12} />}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          data-testid="cleanup-not-played"
        >
          {open
            ? tr("cleanup_games_hide", undefined, "Hide the list")
            : tr("cleanup_games_show", undefined, "Show games by size")}
        </Button>
      </div>
      {open && (
        <div className="mt-3">
          <GameSpace
            host={host}
            titles={titles}
            allKnown={!!list?.whole}
            scan={scan}
            disabled={disabled}
            onChanged={() => {
              setTick((n) => n + 1);
              onRemoved();
            }}
          />
        </div>
      )}
    </Callout>
  );
}
