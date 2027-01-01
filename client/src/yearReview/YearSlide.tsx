// One slide, drawn from the data alone: the same markup on the screen and in the saved file. So no
// hooks, no handlers and no class of the app's own here; the look is yearSlides.css.

import type { ReactNode } from "react";

import { formatDate, formatDuration, formatNumber } from "../lib/formatDate";
import { iconInitials } from "../lib/initials";
import type { Translator } from "../state/lang";
import { GRADES, hoursOf, usualHours, type Slide, type YearData, type YearGame, type YearPatterns } from "./model";

/** The pictures that are there so far, by `cover-<id>` and `back-<id>`. */
export type Pictures = Readonly<Record<string, string>>;

export interface SlideProps {
  slide: Slide;
  data: YearData;
  pictures: Pictures;
  tr: Translator;
  lang: string;
}

function monthName(at: number, lang: string): string {
  try {
    return new Intl.DateTimeFormat(lang, { month: "long" }).format(at);
  } catch {
    return new Intl.DateTimeFormat(undefined, { month: "long" }).format(at);
  }
}

function Cover({ game, pictures }: { game: YearGame; pictures: Pictures }) {
  const src = pictures[`cover-${game.id}`];
  return <span className="yr-cover">{src ? <img src={src} alt="" /> : <span aria-hidden="true">{iconInitials(game.name)}</span>}</span>;
}

function Back({ src }: { src?: string }) {
  return src ? (
    <div className="yr-back" aria-hidden="true">
      <img src={src} alt="" />
    </div>
  ) : null;
}

function Fact({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="yr-fact">
      <dt>{label}</dt>
      <dd>
        <span className="yr-value">{value}</span>
        {sub ? <span className="yr-sub">{sub}</span> : null}
      </dd>
    </div>
  );
}

export function yearTitle(data: YearData, tr: Translator): string {
  return tr("year_head", { year: data.year, console: data.console }, "My {year} on {console}");
}

export function YearSlide({ slide, data, pictures, tr, lang }: SlideProps) {
  const hours = (secs: number) => tr("play_card_hours", { n: formatNumber(hoursOf(secs), lang) }, "{n} h");
  const date = (ms: number) => formatDate(ms, "date", lang);

  switch (slide.kind) {
    case "cover": {
      const since = data.from == null ? null : { date: date(data.from) };
      return (
        <section className="yr-slide yr-first">
          <Back src={data.top[0] && pictures[`back-${data.top[0].id}`]} />
          <div className="yr-body">
            <h2 className="yr-title">{yearTitle(data, tr)}</h2>
            <p className="yr-big">{hours(data.totalSecs)}</p>
            <p className="yr-line">
              {tr("play_card_games", { n: formatNumber(data.games, lang) }, "Games played: {n}")}
              {since ? (
                <>
                  {" · "}
                  {data.gaps
                    ? tr("play_card_since_gaps", since, "since {date}, with gaps")
                    : tr("play_card_since", since, "since {date}")}
                </>
              ) : null}
            </p>
            <ol className="yr-top">
              {data.top.slice(0, 5).map((g) => (
                <li key={g.id}>
                  <Cover game={g} pictures={pictures} />
                  <span className="yr-name" dir="auto">
                    {g.name}
                  </span>
                  <span className="yr-sub">{hours(g.secs)}</span>
                </li>
              ))}
            </ol>
            <p className="yr-made">{data.app}</p>
          </div>
        </section>
      );
    }
    case "game": {
      const g = slide.game;
      return (
        <section className="yr-slide">
          <Back src={pictures[`back-${g.id}`]} />
          <div className="yr-body">
            <div className="yr-game">
              <Cover game={g} pictures={pictures} />
              <div>
                <p className="yr-rank">{formatNumber(slide.rank, lang)}</p>
                <h2 className="yr-title" dir="auto">
                  {g.name}
                </h2>
              </div>
            </div>
            <p className="yr-big">{hours(g.secs)}</p>
            <dl className="yr-facts yr-dates">
              {g.sessions ? <Fact label={tr("year_sessions", undefined, "Sessions")} value={formatNumber(g.sessions, lang)} /> : null}
              {g.first ? <Fact label={tr("year_first", undefined, "First played")} value={date(g.first)} /> : null}
              {g.last ? <Fact label={tr("year_last", undefined, "Last played")} value={date(g.last)} /> : null}
            </dl>
          </div>
        </section>
      );
    }
    case "trophies": {
      const t = slide.trophies;
      const names = {
        platinum: tr("trophies_platinum", undefined, "Platinum"),
        gold: tr("trophies_gold", undefined, "Gold"),
        silver: tr("trophies_silver", undefined, "Silver"),
        bronze: tr("trophies_bronze", undefined, "Bronze"),
      };
      return (
        <section className="yr-slide">
          <div className="yr-body">
            <h2 className="yr-title">{tr("year_trophies", undefined, "Trophies earned")}</h2>
            <p className="yr-big">{formatNumber(GRADES.reduce((n, g) => n + t.counts[g], 0), lang)}</p>
            <dl className="yr-facts yr-grades">
              {GRADES.map((g) => (
                <div key={g} className={`yr-fact yr-${g}`}>
                  <dt>{names[g]}</dt>
                  <dd>
                    <span className="yr-value">{formatNumber(t.counts[g], lang)}</span>
                  </dd>
                </div>
              ))}
            </dl>
            {t.platinums.length > 0 ? (
              <>
                <h3 className="yr-small">{names.platinum}</h3>
                <ul className="yr-list">
                  {t.platinums.slice(0, MOST_PLATINUMS).map((p) => (
                    <li key={`${p.at}-${p.game}`}>
                      <span dir="auto">{p.game}</span>
                      <span className="yr-sub">{date(p.at)}</span>
                    </li>
                  ))}
                </ul>
                {t.platinums.length > MOST_PLATINUMS ? (
                  <p className="yr-sub">+{formatNumber(t.platinums.length - MOST_PLATINUMS, lang)}</p>
                ) : null}
              </>
            ) : null}
            {t.note ? <p className="yr-note">{t.note}</p> : null}
          </div>
        </section>
      );
    }
    case "patterns":
      return <PatternsSlide p={slide.patterns} tr={tr} lang={lang} hours={hours} date={date} />;
    case "who": {
      const most = Math.max(...slide.users.map((u) => u.secs), 1);
      return (
        <section className="yr-slide">
          <div className="yr-body">
            <h2 className="yr-title">{tr("year_who", undefined, "Who played")}</h2>
            <ul className="yr-who">
              {slide.users.map((u, i) => (
                <li key={i}>
                  <span className="yr-name" dir="auto">
                    {u.name}
                  </span>
                  <span className="yr-value">{hours(u.secs)}</span>
                  <span className="yr-bar">
                    <span style={{ width: `${Math.max(2, Math.round((u.secs / most) * 100))}%` }} />
                  </span>
                  {u.most ? <span className="yr-sub">{tr("year_most", { name: u.most }, "Most played: {name}")}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        </section>
      );
    }
  }
}

const MOST_PLATINUMS = 6;

function PatternsSlide({
  p,
  tr,
  lang,
  hours,
  date,
}: {
  p: YearPatterns;
  tr: Translator;
  lang: string;
  hours: (secs: number) => string;
  date: (ms: number) => string;
}) {
  const usual = p.hours ? usualHours(p.hours) : null;
  const clock = (h: number) => formatDate(new Date(2001, 0, 1, h), "time-short", lang);
  const most = Math.max(...(p.hours ?? []), 1);
  return (
    <section className="yr-slide">
      <div className="yr-body">
        <h2 className="yr-title">{tr("year_when", undefined, "When you played")}</h2>
        <dl className="yr-facts yr-tiles">
          {p.month ? <Fact label={tr("year_month", undefined, "Biggest month")} value={monthName(p.month.at, lang)} sub={hours(p.month.secs)} /> : null}
          {p.day ? <Fact label={tr("year_day", undefined, "Biggest day")} value={date(p.day.at)} sub={hours(p.day.secs)} /> : null}
          {p.longest ? (
            <Fact
              label={tr("year_longest", undefined, "Longest session")}
              value={formatDuration(Math.floor(p.longest.secs / 60) * 60, lang)}
              sub={
                <>
                  {p.longest.game ? <bdi>{p.longest.game}</bdi> : null}
                  {p.longest.game ? " · " : null}
                  {date(p.longest.at)}
                </>
              }
            />
          ) : null}
          {p.streak ? (
            <Fact
              label={tr("year_streak", undefined, "Most days in a row")}
              value={formatNumber(p.streak.days, lang)}
              sub={p.streak.days > 1 ? `${date(p.streak.first)} – ${date(p.streak.last)}` : date(p.streak.first)}
            />
          ) : null}
        </dl>
        {usual && p.hours ? (
          <div className="yr-clock">
            <p className="yr-small">{tr("year_usual", undefined, "Usual time")}</p>
            <p className="yr-value">
              {clock(usual.from)} – {clock(usual.to)}
            </p>
            <div className="yr-hours" aria-hidden="true">
              {p.hours.map((h, i) => (
                <span key={i} className={(i - usual.from + 24) % 24 < 3 ? "yr-on" : undefined} style={{ height: `${Math.round(3 + (h / most) * 97)}%` }} />
              ))}
            </div>
            <div className="yr-axis" aria-hidden="true">
              {[0, 6, 12, 18].map((h) => (
                <span key={h}>{clock(h)}</span>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
