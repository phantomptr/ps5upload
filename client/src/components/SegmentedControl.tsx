import { useId } from "react";
import type { LucideIcon } from "lucide-react";
import { haptic } from "../lib/haptics";
import { tvNavActive } from "../lib/tvNav";

export interface Segment {
  value: string;
  label: string;
  icon?: LucideIcon;
}

export interface SegmentedControlProps {
  segments: Segment[];
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
  className?: string;
  /** On a phone, all of them in one row of equal columns, the icon above the words: a screen's
   *  own tabs, which must never wrap or be cut (three at 360 px in every language). */
  fit?: boolean;
}

/**
 * A row of chips: the checked one is a filled white pill, the rest hairline
 * outlines. Implements the WAI-ARIA Radiogroup
 * pattern:
 *
 *   - role="radiogroup" on the container
 *   - role="radio" + aria-checked on each segment
 *   - Arrow keys move between segments (NOT Tab — Tab leaves the group)
 *   - Only the checked segment is in the tab order (tabindex=0; others =-1)
 *
 * Use for view-mode toggles (File Browser list/grid, Activity feed
 * kind, etc).
 */
export function SegmentedControl({
  segments,
  value,
  onChange,
  ariaLabel,
  className = "",
  fit = false,
}: SegmentedControlProps) {
  const groupId = useId();

  const currentIndex = Math.max(
    0,
    segments.findIndex((s) => s.value === value),
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // On a TV, Up and Down leave the row (lib/tvNav); Left and Right still pick.
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && tvNavActive()) return;
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      next = (currentIndex + 1) % segments.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      next = (currentIndex - 1 + segments.length) % segments.length;
    } else if (e.key === "Home") {
      next = 0;
    } else if (e.key === "End") {
      next = segments.length - 1;
    }
    if (next >= 0) {
      e.preventDefault();
      haptic("selection");
      onChange(segments[next].value);
      // Move focus to the newly-checked radio.
      const btn = document.getElementById(`${groupId}-${next}`);
      btn?.focus();
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={[
        fit ? "grid w-full auto-cols-fr grid-flow-col gap-1.5 md:inline-flex md:w-auto md:items-center" : "inline-flex flex-wrap items-center gap-1.5",
        className,
      ].join(" ")}
    >
      {segments.map((seg, i) => {
        const checked = seg.value === value;
        const Icon = seg.icon;
        return (
          <button
            key={seg.value}
            id={`${groupId}-${i}`}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              haptic("selection");
              onChange(seg.value);
            }}
            onKeyDown={handleKeyDown}
            className={[
              // max-md:min-h-11 — segments measured 27px on a phone, well
              // under the 44px touch floor (mobile-design §4.1). Desktop
              // density is unchanged.
              "chip min-h-8 gap-1.5 px-3.5 text-xs font-medium max-md:min-h-11",
              fit ? "max-md:h-auto max-md:min-w-0 max-md:flex-col max-md:gap-1 max-md:!whitespace-normal max-md:!rounded-2xl max-md:px-1 max-md:py-2 max-md:text-center max-md:leading-tight" : "max-md:px-4",
            ].join(" ")}
          >
            {Icon && <Icon size={12} aria-hidden="true" className={fit ? "max-md:h-4 max-md:w-4" : undefined} />}
            {seg.label}
          </button>
        );
      })}
    </div>
  );
}
