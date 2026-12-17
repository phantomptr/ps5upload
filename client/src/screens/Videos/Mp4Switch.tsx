import { useCallback, useEffect, useState } from "react";
import { Download } from "lucide-react";

import { goLiveApi } from "../../lib/goLive";
import { mp4Status, type Mp4Status } from "../../api/videoMp4";
import { Button, ProgressBar, Toggle } from "../../components";
import { useTr } from "../../state/lang";
import { useVideoMp4 } from "../../state/videoMp4";

/** What the engine can do, read when the screen opens and while ffmpeg downloads. */
export function useMp4Status(): [Mp4Status | null, () => void] {
  const [status, setStatus] = useState<Mp4Status | null>(null);
  const read = useCallback(() => void mp4Status().then(setStatus), []);
  useEffect(read, [read]);
  const installing = !!status?.ffmpeg?.install.running;
  useEffect(() => {
    if (!installing) return;
    const t = setInterval(read, 1000);
    return () => clearInterval(t);
  }, [installing, read]);
  return [status, read];
}

/** "Save as MP4" (#1260), and the one-time ffmpeg download a computer needs for it. Nothing where
 *  the engine can't convert at all. */
export function Mp4Switch({ status, onRead }: { status: Mp4Status | null; onRead: () => void }) {
  const tr = useTr();
  const want = useVideoMp4((s) => s.want);
  const setWant = useVideoMp4((s) => s.setWant);
  const [failed, setFailed] = useState<string | null>(null);
  const ff = status?.ffmpeg;
  if (!status || (!status.available && !ff?.supported)) return null;
  const install = async () => {
    setFailed(null);
    try {
      await goLiveApi.installFfmpeg();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
    onRead();
  };
  const st = ff?.install;
  const pct = st?.total_bytes ? Math.round((st.done_bytes / st.total_bytes) * 100) : 0;
  const mb = String(Math.round((ff?.download_bytes ?? 60_000_000) / 1_000_000));
  return (
    <div className="mb-4 space-y-2" data-testid="videos-mp4">
      <Toggle
        checked={want}
        onChange={setWant}
        label={tr("videos_mp4", undefined, "Save as MP4")}
        hint={tr(
          "videos_mp4_hint",
          undefined,
          "The PS5 saves clips as .webm, which many apps can't open. Each clip is converted after it is downloaded, and only the .mp4 is kept.",
        )}
      />
      {want && !status.available && ff && (
        <div className="space-y-2 rounded-md border border-[var(--color-border)] p-3">
          <p className="text-sm">
            {tr(
              "videos_mp4_need",
              { mb },
              `Converting needs a free helper (ffmpeg, about ${mb} MB). Until it is there, clips are saved as .webm.`,
            )}
          </p>
          {st?.running ? (
            <>
              <ProgressBar value={st.step === "downloading" ? pct / 100 : null} />
              <p className="text-xs text-[var(--color-muted)]">
                {st.step === "downloading"
                  ? tr("golive_ffmpeg_downloading", { pct: String(pct) }, `Downloading… ${pct}%`)
                  : st.step === "verifying"
                    ? tr("golive_ffmpeg_verifying", undefined, "Checking the download…")
                    : tr("golive_ffmpeg_unpacking", undefined, "Unpacking…")}
              </p>
            </>
          ) : (
            <Button size="sm" variant="primary" leftIcon={<Download size={14} />} onClick={() => void install()}>
              {tr("golive_ffmpeg_download", undefined, "Download")}
            </Button>
          )}
          {(failed || st?.error) && !st?.running && (
            <p className="text-xs text-[var(--color-bad)]" role="alert">
              {failed ?? st?.message ?? st?.error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
