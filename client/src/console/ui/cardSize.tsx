/**
 * How big the game cards of Games are (#1170): big as they always were, or smaller so that more
 * games fit on the screen. One choice for the grid and for Installed, remembered by this browser.
 */
import { useState } from "react";
import { LayoutGrid } from "lucide-react";
import { t } from "../strings";

export type CardSize = "large" | "medium" | "small";

const SIZES: readonly CardSize[] = ["large", "medium", "small"];
const STORE_KEY = "ps5upload.games.cards";

export function loadCardSize(): CardSize {
  try {
    const v = localStorage.getItem(STORE_KEY) as CardSize | null;
    return v && SIZES.includes(v) ? v : "large";
  } catch {
    return "large";
  }
}

function saveCardSize(v: CardSize): void {
  try {
    localStorage.setItem(STORE_KEY, v);
  } catch {
    /* private mode or blocked storage: the choice just is not remembered */
  }
}

/** The size a press goes to. */
export const nextCardSize = (v: CardSize): CardSize => SIZES[(SIZES.indexOf(v) + 1) % SIZES.length];

const LABEL: Record<CardSize, string> = { large: "cw_cards_large", medium: "cw_cards_medium", small: "cw_cards_small" };

/** The class a grid of cards gets ("" for the usual size). */
export const cardSizeClass = (v: CardSize): string => (v === "large" ? "" : ` is-cards-${v}`);

export function useCardSize(): [CardSize, (v: CardSize) => void] {
  const [size, setSize] = useState<CardSize>(loadCardSize);
  return [
    size,
    (v) => {
      saveCardSize(v);
      setSize(v);
    },
  ];
}

/** The toolbar's button: each press is the next size. */
export function CardSizeButton({ size, onSize }: { size: CardSize; onSize: (v: CardSize) => void }) {
  return (
    <button type="button" className="cw-focusable cw-button" data-action="cards-size" data-cards={size} onClick={() => onSize(nextCardSize(size))}>
      <LayoutGrid aria-hidden />
      <span>{t("cw_cards_size", { size: t(LABEL[size]) })}</span>
    </button>
  );
}
