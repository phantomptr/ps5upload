import { useState } from "react";
import { Download, Gamepad2, LibraryBig } from "lucide-react";

import { Library } from "../library/Library";
import type { SectionContext } from "../sections";
import { t } from "../strings";
import { CardSizeButton, useCardSize } from "../ui/cardSize";
import { TorBox } from "../torbox/TorBox";
import { Games } from "./Games";

export type GamesView = "installed" | "library" | "torbox";

/** The view a Games opening asks for: Installed when opened with view=installed (a game's
 *  "Start, hide or uninstall"), else the Library grid (#1073: installed games and the games on
 *  shares and drives in one grid). */
export function gamesViewOf(params: Record<string, string> | null): GamesView {
  return params?.view === "installed" ? "installed" : "library";
}

/**
 * Games: one grid of every game (#1073), installed or on a share or drive, with Installed one
 * press away for what only an installed game has (start, close, hide, uninstall). A game's page
 * in the grid opens its Installed page directly.
 */
export function GamesSection({ ctx }: { ctx: SectionContext }) {
  const [view, setView] = useState<GamesView>(() => gamesViewOf(ctx.params));
  // Home's "USB drive connected" asks for one scan: switching to Installed and back does not scan again.
  const [scan, setScan] = useState(ctx.params?.scan === "1");
  // The installed game the grid asked to open (its page), or null.
  const [openId, setOpenId] = useState<string | null>(ctx.params?.open ?? null);
  const [cards, setCards] = useCardSize();
  const switcher = (
    <div className="cw-toolbar" role="group" aria-label={t("cw_games_title")}>
      <button
        type="button"
        className="cw-focusable cw-button"
        aria-pressed={view === "library"}
        data-action="games-view-library"
        onClick={() => setView("library")}
      >
        <LibraryBig aria-hidden />
        <span>{t("cw_games_view_library")}</span>
      </button>
      <button
        type="button"
        className="cw-focusable cw-button"
        aria-pressed={view === "installed"}
        data-action="games-view-installed"
        onClick={() => {
          setScan(false);
          setOpenId(null);
          setView("installed");
        }}
      >
        <Gamepad2 aria-hidden />
        <span>{t("cw_games_view_installed")}</span>
      </button>
      <button
        type="button"
        className="cw-focusable cw-button"
        aria-pressed={view === "torbox"}
        data-action="games-view-torbox"
        onClick={() => setView("torbox")}
      >
        <Download aria-hidden />
        <span>{t("cw_torbox_title")}</span>
      </button>
      <CardSizeButton size={cards} onSize={setCards} />
    </div>
  );
  if (view === "torbox") return <TorBox switcher={switcher} />;
  return view === "library" ? (
    <Library
      scan={scan}
      ctx={ctx}
      switcher={switcher}
      cards={cards}
      onOpenInstalled={(id) => {
        setScan(false);
        setOpenId(id);
        setView("installed");
      }}
    />
  ) : (
    <Games ctx={ctx} switcher={switcher} cards={cards} initialOpen={openId} />
  );
}
