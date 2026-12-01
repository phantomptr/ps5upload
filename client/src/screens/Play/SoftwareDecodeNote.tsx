import { useState } from "react";
import { useNavigate } from "react-router";
import { X } from "lucide-react";

import { useTr } from "../../state/lang";
import type { SoftwareDecode } from "../../lib/softwareDecode";

/** The FAQ answer with the Linux steps (FAQ.md, "Play on Linux decodes without the graphics card"). */
export const SOFTWARE_DECODE_FAQ_ITEM = "console-tools--play-on-linux-decodes-without-the-graphics-card-996";

/** Dismissed for this run of the app: the note comes back on the next launch if nothing changed. */
let dismissedThisRun = false;

/** A short note over the picture when the Linux app decodes it on the processor where it can
 *  stutter (#996), with the FAQ's steps one click away. */
export function SoftwareDecodeNote({ reason, low }: { reason: SoftwareDecode; low: boolean }) {
  const tr = useTr();
  const navigate = useNavigate();
  const [gone, setGone] = useState(dismissedThisRun);
  if (gone) return null;
  return (
    <div
      className={`absolute left-3 z-20 flex max-w-[min(28rem,70%)] items-start gap-2 rounded-2xl bg-black/75 px-3 py-2 text-xs text-white/90 ${low ? "top-16" : "top-3"}`}
      data-testid="rp-software-decode"
      data-reason={reason}
      role="status"
    >
      <span className="min-w-0">
        {tr(
          "rp_software_decode",
          undefined,
          "Your computer is decoding the video on the processor, so 1080p60 may stutter. Install your graphics card's video decoding (see FAQ) or choose 720p.",
        )}{" "}
        <button
          type="button"
          className="underline hover:text-white"
          data-testid="rp-software-decode-faq"
          onClick={() => navigate(`/faq?item=${encodeURIComponent(SOFTWARE_DECODE_FAQ_ITEM)}`)}
        >
          {tr("rp_software_decode_faq", undefined, "Open the FAQ")}
        </button>
      </span>
      <button
        type="button"
        className="shrink-0 rounded-full p-0.5 hover:bg-white/15"
        aria-label={tr("dismiss", undefined, "Dismiss")}
        data-testid="rp-software-decode-dismiss"
        onClick={() => {
          dismissedThisRun = true;
          setGone(true);
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}
