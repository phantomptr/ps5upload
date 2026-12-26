import { useEffect, useState } from "react";
import { EyeOff, Trophy as TrophyIcon } from "lucide-react";

import { profileInfo, type ProfileUser } from "../../api/ps5";
import { gameTrophies, trophyIconUrl, type Trophy, type TrophySet, type TrophyView } from "../../api/trophies";
import { Button, Card } from "../../components";
import { Select } from "../../components/Select";
import { transferAddr } from "../../lib/addr";
import { formatDate } from "../../lib/formatDate";
import { useLangStore, useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

const GRADES = ["platinum", "gold", "silver", "bronze"] as const;
const GRADE_COLOR: Record<string, string> = {
  platinum: "#8fb7d9",
  gold: "#d9a92e",
  silver: "#a3adb8",
  bronze: "#b9794a",
};
/** Shown before "Show all": what was earned last, then what comes next. */
const FIRST = 5;

function gradeName(tr: Tr, grade: string): string {
  switch (grade) {
    case "platinum":
      return tr("trophies_platinum", undefined, "Platinum");
    case "gold":
      return tr("trophies_gold", undefined, "Gold");
    case "silver":
      return tr("trophies_silver", undefined, "Silver");
    case "bronze":
      return tr("trophies_bronze", undefined, "Bronze");
    default:
      return grade;
  }
}

/** Earned ones first, the latest on top; then the rest in the game's own order. */
export function trophyOrder(trophies: readonly Trophy[]): Trophy[] {
  return [
    ...trophies.filter((t) => t.earned).sort((a, b) => (b.earned_at ?? 0) - (a.earned_at ?? 0)),
    ...trophies.filter((t) => !t.earned),
  ];
}

function Row({ t, set, host }: { t: Trophy; set: string; host: string }) {
  const tr = useTr();
  // A hidden trophy can give away the story: only when asked for.
  const [shown, setShown] = useState(false);
  const [noPicture, setNoPicture] = useState(false);
  const secret = t.hidden && !t.earned && !shown;
  return (
    <li className="flex items-center gap-3 py-2" data-testid="trophy" data-earned={t.earned}>
      <span className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-[var(--radius-control)] bg-[var(--color-surface-3)]">
        {secret ? (
          <EyeOff size={17} aria-hidden className="text-[var(--color-muted)]" />
        ) : noPicture ? (
          <TrophyIcon size={18} aria-hidden style={{ color: GRADE_COLOR[t.grade] }} />
        ) : (
          <img
            src={trophyIconUrl(host, set, t.id)}
            alt=""
            loading="lazy"
            className={`h-full w-full object-cover ${t.earned ? "" : "opacity-45 grayscale"}`}
            onError={() => setNoPicture(true)}
          />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className="break-words text-sm font-medium">
          {secret ? tr("trophies_hidden", undefined, "Hidden trophy") : t.name}
        </div>
        {secret ? (
          <button
            type="button"
            className="py-0.5 text-start text-xs text-[var(--color-accent-bright)] hover:underline"
            onClick={() => setShown(true)}
          >
            {tr("trophies_reveal", undefined, "Show it anyway")}
          </button>
        ) : (
          <p className="break-words text-xs text-[var(--color-muted)]">{t.detail}</p>
        )}
        {t.earned && t.earned_at ? (
          <p className="text-xs text-[var(--color-good)]">
            {tr("trophies_earned_on", { date: formatDate(new Date(t.earned_at * 1000), "date") }, "Earned {date}")}
          </p>
        ) : null}
      </div>
      <TrophyIcon size={16} className="shrink-0" style={{ color: GRADE_COLOR[t.grade] }} aria-label={gradeName(tr, t.grade)} />
    </li>
  );
}

function SetView({ s, host, titled }: { s: TrophySet; host: string; titled: boolean }) {
  const tr = useTr();
  const [all, setAll] = useState(false);
  const total = s.trophies.length;
  const list = trophyOrder(s.trophies);
  return (
    <div data-testid="trophy-set">
      {titled && s.name ? <h3 className="mb-1 text-sm font-medium">{s.name}</h3> : null}
      {s.progress_known ? (
        <>
          <div className="mb-1 text-sm" data-testid="trophy-count">
            {tr("trophies_count", { earned: s.earned, total }, "{earned} of {total} earned")}
          </div>
          <div
            className="mb-3 h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-3)]"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={s.earned}
            aria-label={tr("trophies_title", undefined, "Trophies")}
          >
            <div className="h-full rounded-full bg-[var(--color-accent)]" style={{ width: `${total ? (100 * s.earned) / total : 0}%` }} />
          </div>
          <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--color-muted)]">
            {GRADES.map((g) => {
              const of = s.trophies.filter((t) => t.grade === g);
              if (of.length === 0) return null;
              return (
                <li key={g} className="flex items-center gap-1.5">
                  <TrophyIcon size={13} aria-hidden style={{ color: GRADE_COLOR[g] }} />
                  <span>
                    {gradeName(tr, g)} {of.filter((t) => t.earned).length}/{of.length}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p className="mb-2 text-xs text-[var(--color-muted)]" data-testid="trophy-unknown">
          {tr("trophies_unknown", undefined, "What was earned can't be read right now. Open this page again in a moment.")}
        </p>
      )}
      <ul className="divide-y divide-[var(--color-border)]">
        {(all ? list : list.slice(0, FIRST)).map((t) => (
          <Row key={t.id} t={t} set={s.set} host={host} />
        ))}
      </ul>
      {total > FIRST ? (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll(!all)} aria-expanded={all} data-testid="trophies-all">
          {all
            ? tr("trophies_fewer", undefined, "Show fewer")
            : tr("trophies_show_all", { n: total }, "Show all {n}")}
        </Button>
      ) : null}
    </div>
  );
}

/** The game's trophies on the connected PS5, and what a user earned. Nothing at all for a game
 *  without any, a PS4 game (its progress is encrypted) or a PS5 that doesn't answer. */
export function TrophiesCard({ host, titleId }: { host: string; titleId: string }) {
  const lang = useLangStore((s) => s.lang);
  const [user, setUser] = useState<string | null>(null);
  const [view, setView] = useState<TrophyView | null>(null);
  const [names, setNames] = useState<ProfileUser[]>([]);

  useEffect(() => {
    let live = true;
    void gameTrophies(host, titleId, lang, user).then((v) => {
      // A read that failed keeps what is shown (and the choice of user with it).
      if (live) setView((old) => v ?? old);
    });
    return () => {
      live = false;
    };
  }, [host, titleId, lang, user]);

  const several = (view?.users.length ?? 0) > 1;
  useEffect(() => {
    if (!several) return;
    let live = true;
    profileInfo(transferAddr(host)).then(
      (p) => {
        if (live) setNames(p.users ?? []);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [host, several]);

  return view ? <TrophiesView view={view} host={host} names={names} onUser={setUser} /> : null;
}

export function TrophiesView({
  view,
  host,
  names,
  onUser,
}: {
  view: TrophyView;
  host: string;
  names: readonly ProfileUser[];
  onUser: (user: string) => void;
}) {
  const tr = useTr();
  const nameOf = (hex: string) => names.find((u) => (u.uid >>> 0) === parseInt(hex, 16))?.username.trim() || hex;
  return (
    <div data-testid="trophies-card" className="min-w-0">
    <Card>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-3 text-[1.0625rem] font-semibold tracking-[-0.01em]">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--color-accent-soft)] text-[var(--color-accent-bright)]">
            <TrophyIcon size={15} aria-hidden />
          </span>
          {tr("trophies_title", undefined, "Trophies")}
        </h2>
        {view.users.length > 1 && view.user ? (
          <Select
            value={view.user}
            onChange={(e) => onUser(e.target.value)}
            block={false}
            options={view.users.map((u) => ({ value: u, label: nameOf(u) }))}
            aria-label={tr("trophies_user", undefined, "Whose trophies")}
          />
        ) : null}
      </div>
      <div className="grid gap-5">
        {view.sets.map((s) => (
          <SetView key={s.set} s={s} host={host} titled={view.sets.length > 1} />
        ))}
      </div>
    </Card>
    </div>
  );
}
