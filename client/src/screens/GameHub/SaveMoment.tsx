import { useState } from "react";
import { Clock } from "lucide-react";

import { saveBackupApi, type SaveMoment } from "../../api/saveBackup";
import { Modal } from "../../components/Modal";
import { engineImageCors } from "../../api/ps5";
import { formatPlayTime } from "../../state/playTime";
import { useTr } from "../../state/lang";

/** A backup's picture: small in the list, larger on a click. Nothing when there is none, or when
 *  it can no longer be read. */
export function MomentPicture({ moment, when }: { moment?: SaveMoment; when: string }) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  const [gone, setGone] = useState(false);
  if (!moment?.picture || gone) return null;
  const src = saveBackupApi.pictureUrl(moment.picture);
  const what = moment.screenshot
    ? tr("save_moment_screenshot", { when }, "Screenshot from around {when}")
    : tr("save_moment_icon", { when }, "The save's picture, {when}");
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={what}
        aria-label={what}
        className="shrink-0 overflow-hidden rounded border border-[var(--color-border)]"
        data-testid="save-moment-picture"
      >
        <img
          src={src}
          crossOrigin={engineImageCors(src)}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => setGone(true)}
          className="h-12 w-20 object-cover"
        />
      </button>
      {open && (
        <Modal open title={what} onClose={() => setOpen(false)}>
          <img
            src={src}
            crossOrigin={engineImageCors(src)}
            alt={moment.words ?? what}
            className="mx-auto max-h-[60vh] w-full rounded object-contain"
          />
          <MomentWords moment={moment} />
        </Modal>
      )}
    </>
  );
}

/** What the game said about the save, and how long the game had been played by then. */
export function MomentWords({ moment }: { moment?: SaveMoment }) {
  const tr = useTr();
  if (!moment?.words && !moment?.play_secs) return null;
  return (
    <span className="block min-w-0" data-testid="save-moment-words">
      {/* The game's own text, in whatever language it writes. */}
      {moment.words && (
        <span className="block break-words font-medium" dir="auto">
          {moment.words}
        </span>
      )}
      {!!moment.play_secs && (
        <span className="flex items-center gap-1 text-[var(--color-muted)]">
          <Clock size={11} aria-hidden />
          {tr("save_moment_played", { time: formatPlayTime(moment.play_secs) }, "Played {time} by then")}
        </span>
      )}
    </span>
  );
}
