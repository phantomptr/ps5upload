// Activity & Logs › Stats: the play time of the connected PS5 as a card to keep or share. The
// picture holds what is on the card and nothing about the PS5 or its users.
import { useEffect, useRef, useState } from "react";
import { Image as ImageIcon, RefreshCw } from "lucide-react";

import { playHistory, type PlayHistory } from "../../api/playHistory";
import { Button, GameIcon, SegmentedControl, Spinner } from "../../components";
import { formatDate, formatNumber } from "../../lib/formatDate";
import { humanizeCaught } from "../../lib/humanizeError";
import { cardHours, playCard, playPeriods, yearRange, type PlayCard, type PlayPeriod } from "../../lib/playCard";
import { useLangStore, useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";

type Loaded = { key: string; history: PlayHistory };

export function PlayTimeCard({ host }: { host: string }) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const periods = playPeriods();
  const [period, setPeriod] = useState<PlayPeriod>("all");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<{ key: string; text: string } | null>(null);
  const [again, setAgain] = useState(0);
  const [saving, setSaving] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const key = `${host}|${period}`;

  useEffect(() => {
    let live = true;
    const range = period === "all" ? undefined : yearRange(period);
    playHistory(host, range?.from, range?.to)
      .then((history) => live && (setLoaded({ key, history }), setError(null)))
      .catch((e: unknown) => live && setError({ key, text: humanizeCaught(e) }));
    return () => {
      live = false;
    };
  }, [host, period, key, again]);

  const history = loaded?.key === key ? loaded.history : null;
  const failed = error?.key === key ? error.text : null;
  const card = history ? playCard(history, period) : null;

  async function save() {
    if (!cardRef.current) return;
    setSaving(true);
    try {
      const [{ toBlob }, { CAPTURE_OPTIONS }, { appSavesToPhotos, saveCapture }] = await Promise.all([
        import("html-to-image"),
        import("../../lib/captureScreenshot"),
        import("../../lib/rpCapture"),
      ]);
      const blob = await toBlob(cardRef.current, { ...CAPTURE_OPTIONS, pixelRatio: 2 });
      if (!blob) throw new Error("empty picture");
      const saved = await saveCapture(blob, `ps5-play-time-${period}.png`, appSavesToPhotos());
      pushNotification("success", tr("play_card_saved", undefined, "Picture saved"), saved.where ? { body: saved.where } : {});
    } catch (e) {
      const { captureErrorText } = await import("../../lib/captureScreenshot");
      pushNotification("error", tr("play_card_not_saved", undefined, "Couldn't save the picture"), {
        body: captureErrorText(e),
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3" data-testid="play-time" aria-label={tr("play_card_title", undefined, "Play time")}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-semibold">{tr("play_card_title", undefined, "Play time")}</h2>
        <SegmentedControl
          fit
          ariaLabel={tr("play_card_period", undefined, "Which time")}
          value={String(period)}
          onChange={(v) => setPeriod(v === "all" ? "all" : Number(v))}
          segments={periods.map((p) => ({
            value: String(p),
            label: p === "all" ? tr("play_card_all", undefined, "All time") : String(p),
          }))}
        />
        <Button
          size="sm"
          variant="secondary"
          leftIcon={<ImageIcon size={14} />}
          disabled={!card}
          loading={saving}
          onClick={() => void save()}
          data-testid="play-time-save"
        >
          {tr("play_card_save", undefined, "Save as a picture")}
        </Button>
      </div>
      {failed ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
          <span role="alert">
            {tr("play_card_failed", undefined, "The play time couldn't be read")}: {failed}
          </span>
          <Button size="sm" variant="ghost" leftIcon={<RefreshCw size={12} />} onClick={() => setAgain((n) => n + 1)}>
            {tr("retry", undefined, "Retry")}
          </Button>
        </div>
      ) : !history ? (
        <Spinner size={16} />
      ) : !card ? (
        <p className="text-xs text-[var(--color-muted)]">
          {period === "all"
            ? tr("play_card_none", undefined, "This PS5 has no play time recorded yet.")
            : tr(
                "play_card_none_year",
                { year: period },
                "Nothing recorded for {year} yet. A PS5 only keeps one total per game, so PS5Upload notes it from day to day, starting today.",
              )}
        </p>
      ) : (
        <Card ref={cardRef} card={card} period={period} host={host} lang={lang} />
      )}
    </section>
  );
}

/** The card as it is saved: its own colours, so the picture looks the same in either theme. */
function Card({
  ref,
  card,
  period,
  host,
  lang,
}: {
  ref: React.Ref<HTMLDivElement>;
  card: PlayCard;
  period: PlayPeriod;
  host: string;
  lang: string;
}) {
  const tr = useTr();
  const hours = (secs: number) =>
    tr("play_card_hours", { n: formatNumber(cardHours(secs), lang) }, "{n} h");
  return (
    <div
      ref={ref}
      data-testid="play-time-card"
      className="w-full max-w-md overflow-hidden rounded-2xl p-6 text-white"
      style={{ background: "linear-gradient(150deg, #0b3b8c 0%, #14235a 45%, #0d0f1c 100%)" }}
    >
      <p className="text-sm font-medium text-white/80">
        {period === "all"
          ? tr("play_card_head_all", undefined, "My PS5 so far")
          : tr("play_card_head_year", { year: period }, "My {year} on PS5")}
      </p>
      <p className="mt-1 text-5xl font-bold tabular-nums">{hours(card.totalSecs)}</p>
      <p className="text-sm text-white/80">
        {tr("play_card_games", { n: card.games }, "Games played: {n}")}
        {card.from !== null && (
          <> · {tr("play_card_since", { date: formatDate(card.from, "date", lang) }, "since {date}")}</>
        )}
      </p>
      <ol className="mt-5 space-y-3">
        {card.top.map((t) => (
          <li key={t.titleId} className="flex items-center gap-3">
            <GameIcon host={host} titleId={t.titleId} label={t.name} size={44} rounded="rounded-lg" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2 text-sm">
                <span className="truncate font-medium">{t.name}</span>
                <span className="shrink-0 tabular-nums text-white/80">{hours(t.secs)}</span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/15">
                <div className="h-full rounded-full bg-white/80" style={{ width: `${Math.max(3, t.share * 100)}%` }} />
              </div>
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-5 text-end text-xs text-white/60">PS5Upload</p>
    </div>
  );
}
