/**
 * Home's "Your library" row (#1073): a few covers from the cached scans and the way to the Games
 * grid, so the games on shares and drives are found from the first screen. With no share set up
 * and nothing scanned it says how to get games there instead.
 */
import { useEffect, useMemo } from "react";
import { LibraryBig, Network } from "lucide-react";
import { fetchQueue } from "../queue/queue";
import { t } from "../strings";
import { CardCover, autoScanLibrary, useLibrarySnapshot } from "./Library";
import { groupEntries } from "./group";
import { CONSOLE_SOURCE, entriesOf, type LibScan, type LibSource } from "./model";

/** How many covers the row shows. */
export const ROW_COVERS = 6;

/** The row's games: those with a cover first, at most ROW_COVERS. */
export function rowGames(sources: readonly LibSource[], scans: ReadonlyMap<string, LibScan | null>) {
  const groups = groupEntries(entriesOf([...sources], scans));
  return groups
    .slice()
    .sort((a, b) => Number(!!b.cover?.icon) - Number(!!a.cover?.icon))
    .slice(0, ROW_COVERS);
}

/** The row without state (tests render it directly). */
export function LibraryRowView({
  sources,
  scans,
  loaded,
  onOpenGames,
  onAddShare,
}: {
  sources: readonly LibSource[];
  scans: ReadonlyMap<string, LibScan | null>;
  loaded: boolean;
  onOpenGames: (() => void) | null;
  onAddShare: (() => void) | null;
}) {
  const games = useMemo(() => rowGames(sources, scans), [sources, scans]);
  if (!loaded) return null;
  const shares = sources.some((s) => s.id !== CONSOLE_SOURCE);
  const scanned = sources.some((s) => scans.get(s.id));
  if (!shares && !scanned) {
    return (
      <section className="cw-card cw-library-empty" data-library-row="empty">
        <p className="cw-usb-new-title">{t("cw_home_library_empty_title")}</p>
        <p className="cw-dim">{t("cw_home_library_empty_body")}</p>
        {onAddShare ? (
          <div className="cw-dialog-buttons">
            <button type="button" className="cw-focusable cw-button is-primary" data-action="home-add-share" onClick={onAddShare}>
              <Network aria-hidden />
              <span>{t("cw_home_library_add_share")}</span>
            </button>
          </div>
        ) : null}
      </section>
    );
  }
  return (
    <section className="cw-home-section" data-library-row="">
      <h2 className="cw-h2">{t("cw_home_library")}</h2>
      {games.length ? (
        <ul className="cw-home-library">
          {games.map((g) => (
            <li key={g.key} className="cw-home-library-item" title={g.title}>
              <CardCover icon={g.cover?.icon ?? ""} titleId="" />
            </li>
          ))}
        </ul>
      ) : (
        <p className="cw-dim">{t("cw_lib_none")}</p>
      )}
      {onOpenGames ? (
        <button type="button" className="cw-focusable cw-button" data-action="home-open-library" onClick={onOpenGames}>
          <LibraryBig aria-hidden />
          <span>{t("cw_home_library_open")}</span>
        </button>
      ) : null}
    </section>
  );
}

/** Home's row, live: reads the cached scans, and scans a day-old library by itself. */
export function LibraryRow({ onOpenGames, onAddShare }: { onOpenGames: (() => void) | null; onAddShare: (() => void) | null }) {
  const { sources, scans, loaded } = useLibrarySnapshot();
  useEffect(() => {
    if (!loaded) return;
    void fetchQueue()
      .catch(() => null)
      .then((q) => autoScanLibrary(q));
  }, [loaded]);
  return <LibraryRowView sources={sources} scans={scans} loaded={loaded} onOpenGames={onOpenGames} onAddShare={onAddShare} />;
}
