import { useState } from "react";

import { Button, Input, Modal } from "../../components";
import { formatDuration } from "../../lib/formatDate";
import { humanizeCaught } from "../../lib/humanizeError";
import { saveKeptTotal } from "../../state/keptPlay";
import { useTr } from "../../state/lang";

/** The engine takes no more. */
const MAX_HOURS = 100_000;

/** What was typed, in seconds; null when it is no play time. An empty field is 0, not both. */
export function typedSeconds(hours: string, minutes: string): number | null {
  const [h, m] = [hours.trim(), minutes.trim()];
  if ((!h && !m) || !/^\d*$/.test(h) || !/^\d*$/.test(m) || Number(m) > 59) return null;
  const secs = Number(h) * 3600 + Number(m) * 60;
  return secs <= MAX_HOURS * 3600 ? secs : null;
}

/** Sets the play time PS5Upload shows for a game. The PS5's own can't be written. */
export function PlayTimeEdit({
  host,
  titleId,
  shownSecs,
  ps5Secs,
  onClose,
}: {
  host: string;
  titleId: string;
  shownSecs: number;
  ps5Secs: number;
  onClose: () => void;
}) {
  const tr = useTr();
  const [hours, setHours] = useState(String(Math.floor(shownSecs / 3600)));
  const [minutes, setMinutes] = useState(String(Math.floor((shownSecs % 3600) / 60)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const typed = typedSeconds(hours, minutes);

  const save = async (secs: number | null) => {
    setSaving(true);
    setError(null);
    try {
      await saveKeptTotal(host, titleId, secs);
      onClose();
    } catch (e) {
      setError(humanizeCaught(e));
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={tr("play_card_title", undefined, "Play time")} size="sm" bodyClassName="">
      <form
        className="space-y-4 px-6 py-4"
        data-testid="play-time-edit"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed !== null && !saving) void save(typed);
        }}
      >
        <div className="grid grid-cols-2 gap-3">
          <Input
            label={tr("play_total_hours", undefined, "Hours")}
            inputMode="numeric"
            maxLength={6}
            value={hours}
            onChange={(e) => setHours(e.target.value)}
          />
          <Input
            label={tr("play_total_minutes", undefined, "Minutes")}
            inputMode="numeric"
            maxLength={2}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
          />
        </div>
        <p className="text-sm text-[var(--color-muted)]">
          {tr(
            "play_total_note",
            undefined,
            "This only changes what PS5Upload shows, not the number on the PS5. New play is added to it.",
          )}
        </p>
        {ps5Secs !== shownSecs && (
          <Button type="button" size="sm" variant="secondary" disabled={saving} onClick={() => void save(null)}>
            {tr("play_total_ps5", { time: formatDuration(ps5Secs) }, "Use what the PS5 says ({time})")}
          </Button>
        )}
        {error && (
          <p role="alert" className="text-sm text-[var(--color-bad)]">
            {tr("nanodns_save_error", undefined, "Couldn't save")}: {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={typed === null} loading={saving}>
            {tr("save", undefined, "Save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
