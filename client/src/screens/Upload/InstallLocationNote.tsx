import { useState } from "react";
import { ChevronDown, ChevronRight, Info } from "lucide-react";

import { useTr } from "../../state/lang";

/** Where the installs in the queue go, said plainly (#1065): the PS5 puts every package install
 *  on the drive set in its own Settings › Storage › Installation location. The installer call the
 *  app uses (and every other install route) takes no drive, so there is no per-install choice;
 *  the note opens a short how-to for changing the setting on the PS5. Game folders are not
 *  installs: they go to the Destination picked in Upload. */
export function InstallLocationNote({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const tr = useTr();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 rounded-full bg-[var(--color-surface-3)] px-2 py-0.5 hover:text-[var(--color-text)]"
        data-testid="queue-install-location"
      >
        <Info size={11} className="shrink-0" aria-hidden />
        {tr(
          "queue_install_location",
          undefined,
          "Installs to your PS5's Installation location (Settings › Storage)",
        )}
        {open ? (
          <ChevronDown size={11} className="shrink-0" aria-hidden />
        ) : (
          <ChevronRight size={11} className="shrink-0 rtl:rotate-180" aria-hidden />
        )}
      </button>
      {open && (
        <span
          className="basis-full whitespace-normal font-normal leading-relaxed"
          data-testid="queue-install-location-how"
        >
          {tr(
            "queue_install_location_how",
            undefined,
            "The PS5 installs every package to the drive set in its own settings; PS5Upload can't pick a drive for each install. To change it, on the PS5 open Settings › Storage › Installation location, then choose a drive under PS5 games and apps, and under PS4 games and apps (these are set separately). Do this before you start the install. Game folders are different: they go to the drive you pick under Destination in Upload & Install.",
          )}
        </span>
      )}
    </>
  );
}
