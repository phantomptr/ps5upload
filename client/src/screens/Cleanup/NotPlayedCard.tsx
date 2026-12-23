import { useEffect, useMemo, useState } from "react";
import { Gamepad2 } from "lucide-react";

import { appsInstalled, type InstalledTitle } from "../../api/ps5";
import { Button, Callout } from "../../components";
import { playFor, useTrackedPlay } from "../../lib/trackedPlay";
import { useTr } from "../../state/lang";
import { InstalledGames } from "./InstalledGames";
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
 * It does not remove anything itself: the list it opens says what each takes and when it was last
 * played, and leads to its page, where it can be uninstalled with its own confirmation.
 */
export function NotPlayedCard({ host }: { host: string }) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  const playByHost = usePlayTimeStore((s) => s.byHost);
  const lastSeenByHost = usePlayTimeStore((s) => s.lastSeenByHost);
  const tracked = useTrackedPlay(host);
  const [titles, setTitles] = useState<InstalledTitle[] | null>(null);

  useEffect(() => {
    if (!host) return;
    let cancelled = false;
    appsInstalled(host)
      .then((r) => {
        if (!cancelled) setTitles(r.titles);
      })
      .catch(() => {
        // No list, no card: Installed Apps says why when it is opened.
      });
    return () => {
      cancelled = true;
    };
  }, [host]);

  const count = useMemo(
    () =>
      titles
        ? notPlayedTitles(titles, (id) => playFor(tracked, { byHost: playByHost, lastSeenByHost }, host, id).seconds)
            .length
        : 0,
    [titles, tracked, playByHost, lastSeenByHost, host],
  );
  const games = useMemo(() => (titles ?? []).filter((t) => !t.system), [titles]);
  if (games.length === 0) return null;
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
          <InstalledGames host={host} titles={games} />
        </div>
      )}
    </Callout>
  );
}
