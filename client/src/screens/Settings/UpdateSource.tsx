import { useEffect, useState } from "react";

import { updateMirrors } from "../../api/ps5";
import { Select } from "../../components/Select";
import { AUTOMATIC, setUpdateSource, updateSource, updateSourceName } from "../../lib/updateSource";
import { isIOS } from "../../lib/platform";
import { useTr } from "../../state/lang";

/** The places besides GitHub this app can update from. Empty: nothing to choose or to name. */
export function useUpdateMirrors(): string[] {
  const [mirrors, setMirrors] = useState<string[]>([]);
  useEffect(() => {
    // The iPhone app can't install an update: its button opens GitHub's file in the browser.
    if (isIOS()) return;
    let gone = false;
    updateMirrors().then(
      (found) => {
        if (!gone && Array.isArray(found)) setMirrors(found);
      },
      () => {
        // A browser, or an app from before this: only GitHub.
      },
    );
    return () => {
      gone = true;
    };
  }, []);
  return mirrors;
}

/** "Update from": Automatic, GitHub or a mirror. Counts from the next check or download on. */
export function UpdateSourceSetting({ mirrors }: { mirrors: string[] }) {
  const tr = useTr();
  const [stored, setStored] = useState(updateSource);
  if (!mirrors.length) return null;
  const places = ["github", ...mirrors];
  return (
    <Select
      label={tr("update_from_label", undefined, "Update from")}
      hint={tr(
        "update_from_hint",
        { mirrors: mirrors.map(updateSourceName).join(", ") },
        "Automatic asks GitHub first, and {mirrors} when GitHub doesn't answer. Every file is checked before it's installed, wherever it comes from.",
      )}
      value={places.includes(stored) ? stored : AUTOMATIC}
      onChange={(e) => {
        setUpdateSource(e.target.value);
        setStored(e.target.value);
      }}
      options={[
        { value: AUTOMATIC, label: tr("update_from_auto", undefined, "Automatic") },
        ...places.map((id) => ({ value: id, label: updateSourceName(id) })),
      ]}
      block={false}
      data-testid="update-from"
    />
  );
}

/** Where this update comes from, and that it isn't the place that was chosen. */
export function UpdateSourceLine({ mirrors, source }: { mirrors: string[]; source: string | undefined }) {
  const tr = useTr();
  if (!mirrors.length || !source) return null;
  const chosen = updateSource();
  const other = ["github", ...mirrors].includes(chosen) && chosen !== source;
  return (
    <div className="text-xs text-[var(--color-muted)]" data-testid="update-source">
      {other
        ? tr(
            "update_from_other",
            { chosen: updateSourceName(chosen), source: updateSourceName(source) },
            "{chosen} didn't work, so this is from {source}.",
          )
        : tr("update_from_source", { source: updateSourceName(source) }, "From {source}")}
    </div>
  );
}
