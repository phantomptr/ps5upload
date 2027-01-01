// Activity & Logs › Stats: the play time of the connected PS5 as a card to keep or share. The
// picture holds what is on the card and nothing about the PS5 or its users: a card made for one
// user does not name that user.
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Image as ImageIcon, Play, RefreshCw } from "lucide-react";

import { playHistory, type PlayHistory } from "../../api/playHistory";
import { profileInfo, type ProfileUser } from "../../api/ps5";
import { Button, GameIcon, SegmentedControl, Select, Spinner } from "../../components";
import { consoleAddr } from "../../lib/addr";
import { formatDate, formatNumber } from "../../lib/formatDate";
import { humanizeCaught } from "../../lib/humanizeError";
import {
  cardHours,
  cardUsers,
  playCard,
  playPeriods,
  yearHere,
  yearRange,
  type PlayCard,
  type PlayPeriod,
} from "../../lib/playCard";
import { useTitleInfo } from "../../lib/useTitleInfo";
import { useLangStore, useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import type { YearData } from "../../yearReview/model";
import { userHex, userName } from "../Saves/saveUsers";
import { lookUpNames, playArtUrl, trophiesFrom, unnamed, yearFrom, yearTrophies } from "./playYear";

const YearReview = lazy(() => import("../../yearReview/YearReview").then((m) => ({ default: m.YearReview })));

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
  /** Whose play time the card shows: one of the PS5's users, or everyone's (null). */
  const [user, setUser] = useState<number | null>(null);
  /** The PS5's users by name; null until the PS5 has said. */
  const [named, setNamed] = useState<ProfileUser[] | null>(null);
  /** "Play my year", when it is open; `complete` once all of its data is in. */
  const [show, setShow] = useState<{ data: YearData; complete: boolean } | null>(null);
  const [opening, setOpening] = useState(false);
  /** Goes up when the slides close or this card goes: what was asked for them is dropped then. */
  const showing = useRef(0);
  const yearButton = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const key = `${host}|${period}`;

  useEffect(() => {
    let live = true;
    const range = period === "all" ? undefined : yearRange(period);
    playHistory(host, range?.from, range?.to, period === "all" ? undefined : yearHere(period))
      .then((history) => live && (setLoaded({ key, history }), setError(null)))
      .catch((e: unknown) => live && setError({ key, text: humanizeCaught(e) }));
    return () => {
      live = false;
    };
  }, [host, period, key, again]);

  const history = loaded?.key === key ? loaded.history : null;
  const failed = error?.key === key ? error.text : null;
  // Only the PS5's own sessions say who played, so only a year counted from them can be one user's.
  const users = history ? cardUsers(history, period) : [];
  const picked = user !== null && users.includes(user) ? user : null;
  const card = history ? playCard(history, period, 5, picked) : null;
  const several = users.length > 0;

  // The users' names as the PS5 has them, asked once there is somebody to pick. Until it answers a
  // user shows by ID, and one who is gone from the PS5 stays that way.
  useEffect(() => {
    if (!several || named !== null) return;
    let live = true;
    profileInfo(consoleAddr(host))
      .then((p) => live && setNamed(p.users ?? []))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [host, several, named]);

  useEffect(
    () => () => {
      showing.current += 1;
      setShow(null);
      setOpening(false);
    },
    [host],
  );

  const userLabel = (id: number) =>
    named === null
      ? userHex(id)
      : (userName(id, named) ?? tr("saves_user_other", { id: userHex(id) }, "Other user ({id})"));

  async function playYear(year: number) {
    const mine = ++showing.current;
    const live = () => showing.current === mine;
    setOpening(true);
    try {
      const range = yearRange(year);
      const here = yearHere(year);
      const h = await playHistory(host, range.from, range.to, here, true);
      const data = yearFrom(h, year, picked, userLabel, host);
      if (!live() || !data) return;
      setShow({ data, complete: false });
      setOpening(false);
      // The rest comes in while the first slides are looked at.
      const [names, earned] = await Promise.all([lookUpNames(unnamed(data)), yearTrophies(host, here, lang)]);
      if (!live()) return;
      const trophies = trophiesFrom(earned, picked, {
        ps5Only: tr("year_trophies_ps5", undefined, "PS5 games only."),
        part: tr("year_trophies_part", undefined, "Some trophies couldn't be read, so there may be more."),
      });
      setShow({ data: { ...(yearFrom(h, year, picked, userLabel, host, names) ?? data), trophies }, complete: true });
    } catch (e) {
      if (live()) pushNotification("error", tr("play_card_failed", undefined, "The play time couldn't be read"), { body: humanizeCaught(e) });
    } finally {
      if (live()) setOpening(false);
    }
  }

  function closeYear() {
    showing.current += 1;
    setShow(null);
    // It was busy, so without the focus, when the slides opened over it.
    requestAnimationFrame(() => yearButton.current?.focus({ preventScroll: true }));
  }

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
        {several && (
          <div className="w-[11rem] max-w-full">
            <Select
              aria-label={tr("play_card_user", undefined, "Whose play time")}
              value={picked === null ? "" : String(picked)}
              onChange={(e) => setUser(e.target.value ? Number(e.target.value) : null)}
              options={[
                { value: "", label: tr("saves_user_all", undefined, "All users") },
                ...users.map((id) => ({
                  value: String(id),
                  label: userLabel(id),
                })),
              ]}
              data-testid="play-time-user"
            />
          </div>
        )}
        {period !== "all" && card && (
          <Button
            size="sm"
            leftIcon={<Play size={14} />}
            loading={opening}
            onClick={(e) => {
              yearButton.current = e.currentTarget;
              void playYear(period);
            }}
            data-testid="play-year"
          >
            {tr("year_play", undefined, "Play my year")}
          </Button>
        )}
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
                "Nothing recorded for {year} yet. The PS5's own log has no finished game sessions of that year that PS5Upload could read, so it counts from today on.",
              )}
        </p>
      ) : (
        <Card ref={cardRef} card={card} period={period} host={host} lang={lang} />
      )}
      {show && (
        <Suspense fallback={null}>
          <YearReview data={show.data} complete={show.complete} fileName={`ps5-my-year-${show.data.year}`} onClose={closeYear} />
        </Suspense>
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
  const since = card.from === null ? null : { date: formatDate(card.from, "date", lang) };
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
        {since && (
          <>
            {" · "}
            {card.gaps
              ? tr("play_card_since_gaps", since, "since {date}, with gaps")
              : tr("play_card_since", since, "since {date}")}
          </>
        )}
      </p>
      <ol className="mt-5 space-y-3">
        {card.top.map((t) => (
          <Row key={t.titleId} t={t} host={host} hours={hours(t.secs)} />
        ))}
      </ol>
      <p className="mt-5 text-end text-xs text-white/60">PS5Upload</p>
    </div>
  );
}

function Row({ t, host, hours }: { t: PlayCard["top"][number]; host: string; hours: string }) {
  // A game that was gone from the PS5 before its name was kept: the name and cover of its page.
  const gone = useTitleInfo(t.name === t.titleId ? t.titleId : null);
  const name = gone?.title ?? t.name;
  return (
    <li className="flex items-center gap-3">
      <GameIcon
        host={host}
        titleId={t.titleId}
        label={name}
        fallbackSrc={playArtUrl(host, t.titleId, "cover", gone?.coverImageUrl)}
        size={44}
        rounded="rounded-lg"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2 text-sm">
          <span className="truncate font-medium">{name}</span>
          <span className="shrink-0 tabular-nums text-white/80">{hours}</span>
        </div>
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/15">
          <div className="h-full rounded-full bg-white/80" style={{ width: `${Math.max(3, t.share * 100)}%` }} />
        </div>
      </div>
    </li>
  );
}
