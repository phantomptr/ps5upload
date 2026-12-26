import { ExternalLink, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { homebrewCatalog, homebrewPage, type HomebrewApp, type HomebrewCatalog } from "../../api/homebrew";
import { Badge, Button, ErrorCard, Input, Spinner } from "../../components";
import { formatBytes } from "../../lib/format";
import { formatDate } from "../../lib/formatDate";
import { homebrewMatches, shelfFallback, shelves } from "../../lib/homebrewList";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

/** Rows drawn at first and with each "Show more": the list has hundreds. */
const PAGE = 40;

function shelfName(tr: Tr, id: string): string {
  switch (id) {
    case "console-ports":
      return tr("homebrew.shelf_console_ports", undefined, "Console ports");
    case "emulators":
      return tr("homebrew.shelf_emulators", undefined, "Emulators");
    case "utilities":
      return tr("homebrew.shelf_utilities", undefined, "Utilities");
    case "pc-ports":
      return tr("homebrew.shelf_pc_ports", undefined, "PC ports");
    case "video":
      return tr("homebrew.shelf_video", undefined, "Video");
    case "homebrew-games":
      return tr("homebrew.shelf_games", undefined, "Homebrew games");
    case "streaming":
      return tr("homebrew.shelf_streaming", undefined, "Streaming");
    case "music":
      return tr("homebrew.shelf_music", undefined, "Music");
    case "ai":
      return tr("homebrew.shelf_ai", undefined, "AI");
    default:
      return shelfFallback(id);
  }
}

/** The public catalogue of PS5 homebrew, to look through. Nothing here touches a console. */
export default function HomebrewPanel() {
  const tr = useTr();
  const [catalog, setCatalog] = useState<HomebrewCatalog | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [query, setQuery] = useState("");
  const [shelf, setShelf] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);

  const load = useCallback(async (refresh: boolean) => {
    setBusy(true);
    try {
      setCatalog(await homebrewCatalog(refresh));
      setFailed(null);
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => void load(false), [load]);

  const allShelves = useMemo(() => shelves(catalog?.apps ?? []), [catalog]);
  const found = useMemo(() => homebrewMatches(catalog?.apps ?? [], query, shelf), [catalog, query, shelf]);
  const pick = (next: string | null) => {
    setShelf(next);
    setShown(PAGE);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-full sm:w-64">
          <Input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(PAGE);
            }}
            placeholder={tr("homebrew.search", undefined, "Search homebrew")}
            aria-label={tr("homebrew.search", undefined, "Search homebrew")}
            className="text-xs"
          />
        </div>
        <Button
          variant="secondary"
          size="sm"
          leftIcon={busy ? <Spinner size={12} tone="inherit" /> : <RefreshCw size={12} />}
          disabled={busy}
          onClick={() => void load(true)}
        >
          {tr("refresh", undefined, "Refresh")}
        </Button>
        {catalog && (
          <span className="text-xs text-[var(--color-muted)]" role="status">
            {tr("homebrew.count", { shown: found.length, total: catalog.apps.length }, "{shown} of {total}")}
          </span>
        )}
      </div>

      {failed && (
        <ErrorCard
          title={tr("homebrew.failed", undefined, "The homebrew list couldn't be loaded")}
          detail={failed}
          onRetry={() => void load(true)}
          retrying={busy}
        />
      )}
      {catalog?.offline && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "homebrew.offline",
            { when: formatDate(catalog.checked_at * 1000) },
            "The list couldn't be refreshed. This is the copy from {when}.",
          )}
        </p>
      )}

      {allShelves.length > 1 && (
        <div className="flex gap-1.5 max-sm:overflow-x-auto max-sm:pb-1 sm:flex-wrap" role="group" aria-label={tr("homebrew.shelves", undefined, "Kinds of homebrew")}>
          {[null, ...allShelves].map((id) => (
            <Button
              key={id ?? "all"}
              size="sm"
              variant={shelf === id ? "primary" : "secondary"}
              aria-pressed={shelf === id}
              className="shrink-0"
              onClick={() => pick(id)}
            >
              {id === null ? tr("homebrew.all", undefined, "All") : shelfName(tr, id)}
            </Button>
          ))}
        </div>
      )}

      {catalog && found.length === 0 && (
        <p className="rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] p-6 text-center text-xs text-[var(--color-muted)]">
          {tr("homebrew.none", undefined, "Nothing matches your search.")}
        </p>
      )}
      {found.length > 0 && (
        <ul className="surface-panel divide-y divide-[var(--color-border)]">
          {found.slice(0, shown).map((a) => (
            <HomebrewRow key={a.id} app={a} />
          ))}
        </ul>
      )}
      {found.length > shown && (
        <Button variant="secondary" size="sm" onClick={() => setShown((n) => n + PAGE)}>
          {tr("homebrew.more", undefined, "Show more")}
        </Button>
      )}
    </div>
  );
}

function HomebrewRow({ app }: { app: HomebrewApp }) {
  const tr = useTr();
  const updated = app.updated ? Date.parse(app.updated) : NaN;
  const facts = [
    app.author,
    app.category && shelfName(tr, app.category),
    app.size ? formatBytes(app.size) : null,
    Number.isFinite(updated) ? formatDate(updated, "date") : null,
  ].filter(Boolean);
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-2.5">
      <div className="min-w-[min(100%,14rem)] flex-1">
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="text-sm font-medium" dir="auto">{app.name}</span>
          {app.version && <span className="text-xs text-[var(--color-muted)]">{app.version}</span>}
          {app.status === "coming_soon" && <Badge>{tr("homebrew.soon", undefined, "Coming soon")}</Badge>}
        </div>
        {app.description && <p className="max-w-3xl text-xs leading-relaxed" dir="auto">{app.description}</p>}
        <p className="text-xs text-[var(--color-muted)]">{facts.join(", ")}</p>
      </div>
      <Button
        variant="secondary"
        size="sm"
        leftIcon={<ExternalLink size={12} />}
        aria-label={tr("homebrew.open_page_of", { name: app.name }, "Open the page of {name}")}
        onClick={() => void openExternalUrl(homebrewPage(app.id))}
      >
        {tr("homebrew.open_page", undefined, "Open page")}
      </Button>
    </li>
  );
}
