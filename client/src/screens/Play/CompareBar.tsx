import { X } from "lucide-react";

import { useTr } from "../../state/lang";
import { useRemotePlayStore } from "../../state/remotePlay";

/** Presses and keys on the bar are the bar's: never the picture's, never the pad's. */
const keep = (e: { stopPropagation(): void }) => e.stopPropagation();

/** While Compare is on (Settings › Picture tools): what each side of the line is, the line's place,
 *  and the way out, along the bottom of the picture. */
export function CompareBar() {
  const tr = useTr();
  const at = useRemotePlayStore((s) => s.compare);
  const setCompare = useRemotePlayStore((s) => s.setCompare);
  if (at === null) return null;
  return (
    <div
      className="absolute bottom-3 left-1/2 z-20 flex w-[min(34rem,calc(100%-1.5rem))] -translate-x-1/2 items-center gap-2 rounded-2xl bg-black/80 px-3 py-2 text-xs text-white/90"
      onClick={keep}
      onDoubleClick={keep}
      onPointerDown={keep}
      onPointerMove={keep}
      onPointerUp={keep}
      onKeyDown={keep}
      onKeyUp={keep}
      data-testid="rp-compare-bar"
    >
      <span className="shrink-0">{tr("rp_compare_before", undefined, "As sent")}</span>
      <input
        type="range"
        min={0}
        max={100}
        value={Math.round(at * 100)}
        onChange={(e) => setCompare(Number(e.target.value) / 100)}
        aria-label={tr("rp_compare", undefined, "Compare")}
        className="min-w-0 flex-1 accent-white"
        data-testid="rp-compare-line"
      />
      <span className="shrink-0">{tr("rp_compare_after", undefined, "With the tools")}</span>
      <button
        type="button"
        className="grid h-7 w-7 shrink-0 place-items-center rounded-full hover:bg-white/20"
        onClick={() => setCompare(null)}
        aria-label={tr("rp_phone_close", undefined, "Close")}
        data-testid="rp-compare-close"
      >
        <X size={16} />
      </button>
    </div>
  );
}
