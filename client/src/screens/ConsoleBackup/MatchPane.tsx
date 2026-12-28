// Backup & Restore › Match another PS5: what the connected PS5 has that another in the list does
// not, and copying it across. Games go through the other console's upload queue (as Files › Send to
// another console), saves one after another through the engine. Nothing there is replaced.
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { GitCompareArrows, Send } from "lucide-react";

import {
  appsInstalled,
  profileInfo,
  savesList,
  scanLibraryChecked,
  type ProfileUser,
  type SaveEntry,
} from "../../api/ps5";
import { Button, Card, Checkbox, ErrorCard, ProgressBar, Select, SuccessCard, WarningCard } from "../../components";
import { consoleAddr, hostOf } from "../../lib/addr";
import { likelyUser, missingGames, missingSaves, type MissingGame } from "../../lib/consoleMatch";
import { formatBytes } from "../../lib/format";
import { queueLinkFor } from "../../lib/gamePage";
import { humanizeCaught } from "../../lib/humanizeError";
import { useOnChange } from "../../lib/useOnChange";
import { queueConsoleSend } from "../../state/consoleSendQueue";
import { useTr } from "../../state/lang";
import { pushNotification } from "../../state/notifications";
import { clearSaveCopy, copySaves, saveCopyKey, stopSaveCopy, useSaveCopyRuns, type SaveCopyRun } from "../../state/saveCopyRun";
import { profileNameForHost, useRosterStore } from "../../state/roster";
import { SendToConsoleDialog } from "../FileSystem/SendToConsoleDialog";
import { notActivatedNote } from "../Saves/notActivated";

/** One console, read for the comparison. */
interface Read {
  games: Awaited<ReturnType<typeof readGames>>;
  saves: SaveEntry[];
  users: ProfileUser[];
}

async function readGames(host: string) {
  const [apps, library] = await Promise.all([
    appsInstalled(consoleAddr(host)),
    scanLibraryChecked(consoleAddr(host)),
  ]);
  return {
    titles: apps.titles,
    library: library.entries,
    partial: apps.incomplete || apps.registeredUnavailable || library.incomplete,
  };
}

async function readConsole(host: string): Promise<Read> {
  const [games, saves, profile] = await Promise.all([
    readGames(host),
    savesList(consoleAddr(host)),
    profileInfo(consoleAddr(host)),
  ]);
  return { games, saves: saves.saves, users: profile.users ?? [] };
}

type Compared = { from: Read; to: Read; target: string };

const userLabel = (u: ProfileUser) => u.username || u.uid_hex;

export function MatchPane({ host }: { host: string }) {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const others = useMemo(
    () => profiles.filter((p) => hostOf(p.host) !== hostOf(host)),
    [profiles, host],
  );
  const [picked, setPicked] = useState("");
  const target = hostOf(others.some((p) => hostOf(p.host) === picked) ? picked : (others[0]?.host ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Compared | null>(null);
  // Another console picked, or another connected, while one was read: that answer is dropped.
  const turn = useRef(0);
  useOnChange(`${host}|${target}`, () => {
    turn.current += 1;
    setResult(null);
    setError(null);
    setBusy(false);
  });
  const copying = useSaveCopyRuns((s) => s.byPair[saveCopyKey(host, target)]);

  const nameOf = (h: string) => profileNameForHost(h, profiles) || h;

  async function compare() {
    const mine = ++turn.current;
    setBusy(true);
    setError(null);
    // Which of the two could not be read is said with its name.
    let failed = host;
    const read = (h: string) =>
      readConsole(h).catch((e: unknown) => {
        failed = h;
        throw e;
      });
    try {
      const [from, to] = await Promise.all([read(host), read(target)]);
      if (turn.current !== mine) return;
      clearSaveCopy(host, target);
      setResult({ from, to, target });
    } catch (e) {
      if (turn.current === mine) setError(`${nameOf(failed)}: ${humanizeCaught(e)}`);
    } finally {
      if (turn.current === mine) setBusy(false);
    }
  }

  if (others.length === 0) {
    return <WarningCard title={tr("saves_sync_no_other", undefined, "Add your other PS5 under Consoles first.")} />;
  }
  return (
    <div className="space-y-4" data-testid="cb-match">
      <Card>
        <h2 className="text-sm font-semibold">
          {tr("match_title", { from: nameOf(host) }, "What {from} has that your other PS5 doesn't")}
        </h2>
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "match_hint",
            undefined,
            "Compares the games and saves of both, then copies what you pick. Nothing on the other PS5 is replaced or deleted. Both need to be on, with the helper running.",
          )}
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <Select
            block={false}
            label={tr("match_other", undefined, "Other PS5")}
            value={target}
            disabled={busy}
            onChange={(e) => setPicked(e.target.value)}
          >
            {others.map((p) => (
              <option key={p.id} value={hostOf(p.host)}>
                {p.name || p.host}
              </option>
            ))}
          </Select>
          <Button
            leftIcon={<GitCompareArrows size={16} />}
            loading={busy}
            onClick={() => void compare()}
            data-testid="match-compare"
          >
            {tr("match_compare", undefined, "Compare")}
          </Button>
        </div>
      </Card>
      {error && <ErrorCard title={tr("match_failed", undefined, "Couldn't compare the two")} detail={error} />}
      {/* Started here before, and this page was left since: it is still going, or done. */}
      {!result && copying && (
        <Card>
          <h3 className="text-sm font-semibold">{tr("match_saves", undefined, "Saves")}</h3>
          <CopyRun run={copying} targetName={nameOf(target)} onStop={() => stopSaveCopy(host, target)} />
        </Card>
      )}
      {result && (
        <>
          {(result.from.games.partial || result.to.games.partial) && (
            <WarningCard
              title={tr(
                "match_partial",
                undefined,
                "Some folders couldn't be read, so a game listed here may be on the other PS5 already.",
              )}
            />
          )}
          <Games from={host} result={result} targetName={nameOf(result.target)} />
          <Saves from={host} result={result} targetName={nameOf(result.target)} />
        </>
      )}
    </div>
  );
}

function Games({ from, result, targetName }: { from: string; result: Compared; targetName: string }) {
  const tr = useTr();
  const games = useMemo(() => missingGames(result.from.games, result.to.games), [result]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [sending, setSending] = useState<MissingGame[] | null>(null);
  const [sent, setSent] = useState<ReadonlySet<string>>(new Set());
  const copies = games.filter((g) => g.item);
  const packages = games.filter((g) => !g.item);
  const open = copies.filter((g) => !sent.has(g.titleId));
  if (games.length === 0) {
    return (
      <SuccessCard
        title={tr("match_games_none", { name: targetName }, "{name} has every game this PS5 has.")}
      />
    );
  }
  const toggle = (id: string, on: boolean) =>
    setPicked((p) => {
      const next = new Set(p);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const chosen = open.filter((g) => picked.has(g.titleId));
  return (
    <Card>
      <h3 className="text-sm font-semibold">{tr("match_games", { n: games.length }, "Games ({n})")}</h3>
      {copies.length > 0 && (
        <>
          <Checkbox
            className="mt-2"
            checked={open.length > 0 && chosen.length === open.length}
            indeterminate={chosen.length > 0 && chosen.length < open.length}
            disabled={open.length === 0}
            onChange={(on) => setPicked(new Set(on ? open.map((g) => g.titleId) : []))}
            label={tr("match_all", undefined, "All that can be copied")}
          />
          <ul className="mt-1 max-h-72 space-y-1 overflow-y-auto ps-4" data-testid="match-games">
            {copies.map((g) => (
              <li key={g.titleId}>
                <Checkbox
                  checked={picked.has(g.titleId) && !sent.has(g.titleId)}
                  disabled={sent.has(g.titleId)}
                  onChange={(on) => toggle(g.titleId, on)}
                  label={
                    <span className="text-sm">
                      {g.name}
                      <span className="ms-2 text-xs text-[var(--color-muted)]">
                        {sent.has(g.titleId)
                          ? tr("match_queued", undefined, "In the queue")
                          : g.item && g.item.size > 0
                            ? formatBytes(g.item.size)
                            : g.titleId}
                      </span>
                    </span>
                  }
                />
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              leftIcon={<Send size={16} />}
              disabled={chosen.length === 0}
              onClick={() => setSending(chosen)}
              data-testid="match-send-games"
            >
              {tr("match_send_games", { n: chosen.length }, "Copy games ({n})…")}
            </Button>
            <span className="text-xs text-[var(--color-muted)]">
              {tr(
                "match_register_note",
                { name: targetName },
                "Once a game has arrived, register it under Games on {name} so its tile appears.",
              )}
            </span>
          </div>
        </>
      )}
      {packages.length > 0 && (
        <details className="mt-3 text-xs" open={copies.length === 0} data-testid="match-packages">
          <summary className="cursor-pointer text-[var(--color-muted)]">
            {tr(
              "match_packages",
              { n: packages.length },
              "Can't be copied ({n}): installed from a package, or the game's files weren't found. Install or upload these from your own files",
            )}
          </summary>
          <ul className="mt-1 list-disc space-y-0.5 ps-5">
            {packages.map((g) => (
              <li key={g.titleId}>
                {g.name} <span className="text-[var(--color-muted)]">{g.titleId}</span>
              </li>
            ))}
          </ul>
          <Link to="/send" className="mt-2 inline-block text-[var(--color-accent)]">
            {tr("match_open_send", undefined, "Open Upload & Install")}
          </Link>
        </details>
      )}
      {sending && (
        <SendToConsoleDialog
          fromHost={hostOf(from)}
          items={sending.flatMap((g) => (g.item ? [g.item] : []))}
          startDir="/data/homebrew"
          onCancel={() => setSending(null)}
          onConfirm={(target, _dir, dests) => {
            const items = sending.flatMap((g) => (g.item ? [g.item] : []));
            queueConsoleSend(from, target, items, dests);
            // Only what went to the console compared with is no longer missing there.
            if (hostOf(target) === result.target) {
              setSent((s) => new Set([...s, ...sending.map((g) => g.titleId)]));
            }
            setSending(null);
            const name = profileNameForHost(target, useRosterStore.getState().profiles) || target;
            pushNotification("info", tr("fs_send_queued", { n: items.length, name }, "{n} queued for {name}"), {
              link: queueLinkFor(target, from),
            });
          }}
        />
      )}
    </Card>
  );
}

/** How copying the saves goes, and how it went. */
function CopyRun({ run, targetName, onStop }: { run: SaveCopyRun; targetName: string; onStop: () => void }) {
  const tr = useTr();
  return (
    <>
      {!run.over && (
        <div className="mt-3 space-y-2">
          <ProgressBar
            value={run.total ? run.done / run.total : 0}
            label={tr("match_saves", undefined, "Saves")}
          />
          <div className="flex items-center justify-between gap-2 text-xs">
            <span>{tr("match_copying", { done: run.done, total: run.total }, "Saves copied: {done} of {total}")}</span>
            <Button size="sm" variant="secondary" disabled={run.stopping} onClick={onStop}>
              {tr("match_stop", undefined, "Stop after this one")}
            </Button>
          </div>
        </div>
      )}
      {run.over && run.copied.length > 0 && (
        <p className="mt-3 text-sm" data-testid="match-saves-done">
          {tr("match_saves_done", { n: run.copied.length, name: targetName }, "Saves copied to {name}: {n}")}
        </p>
      )}
      {run.failed.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs text-[var(--color-bad)]" role="alert">
          {run.failed.map((f) => (
            <li key={f.titleId}>
              {f.name}: {f.why}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function Saves({ from, result, targetName }: { from: string; result: Compared; targetName: string }) {
  const tr = useTr();
  const [fromUser, setFromUser] = useState(() => {
    const has = (u: ProfileUser) => result.from.saves.some((s) => s.kind === "ps5" && s.user_id >>> 0 === u.uid >>> 0);
    return (result.from.users.find(has) ?? result.from.users[0])?.uid ?? 0;
  });
  const guess = (uid: number) =>
    likelyUser(result.from.users.find((u) => u.uid === uid)?.username, result.to.users);
  const [toUser, setToUser] = useState(() => guess(fromUser));
  const run = useSaveCopyRuns((s) => s.byPair[saveCopyKey(from, result.target)]);
  /** What went across since the two were compared, by user there. */
  const [before, setBefore] = useState<ReadonlySet<string>>(new Set());
  const copied = useMemo(
    () => new Set([...before, ...(run?.copied ?? []).map((path) => `${run?.toUser}:${path}`)]),
    [before, run],
  );
  const forgetRun = () => {
    setBefore(copied);
    clearSaveCopy(from, result.target);
  };
  const missing = useMemo(
    () =>
      toUser === 0
        ? []
        : missingSaves(result.from.saves, fromUser, result.to.saves, toUser).filter(
            (s) => !copied.has(`${toUser}:${s.path}`),
          ),
    [result, fromUser, toUser, copied],
  );
  const names = useMemo(
    () => new Map(result.from.games.titles.map((t) => [(t.saveTitleId ?? t.titleId).toUpperCase(), t.titleName])),
    [result],
  );
  const nameOf = (id: string) => names.get(id.toUpperCase()) ?? id;
  const running = !!run && !run.over;
  const toNote = notActivatedNote(result.to.users.find((u) => u.uid === toUser), tr);

  const copyAll = () => {
    setBefore(copied);
    void copySaves(
      from,
      result.target,
      toUser,
      missing.map((s) => ({ titleId: s.title_id, name: nameOf(s.title_id), path: s.path })),
    );
  };

  return (
    <Card>
      <h3 className="text-sm font-semibold">{tr("match_saves", undefined, "Saves")}</h3>
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "match_saves_hint",
          undefined,
          "Only saves the other user doesn't have. For a game both have a save of, pick the one to keep in Save Data. Close the games first.",
        )}{" "}
        <Link to="/saves" className="text-[var(--color-accent)]">
          {tr("match_open_saves", undefined, "Open Save Data")}
        </Link>
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <Select
          block={false}
          label={tr("match_user_from", undefined, "Saves of")}
          value={String(fromUser)}
          disabled={running}
          onChange={(e) => {
            const uid = Number(e.target.value);
            setFromUser(uid);
            setToUser(guess(uid));
            forgetRun();
          }}
        >
          {result.from.users.map((u) => (
            <option key={u.uid} value={u.uid}>
              {userLabel(u)}
            </option>
          ))}
        </Select>
        <Select
          block={false}
          label={tr("match_user_to", { name: targetName }, "Go to, on {name}")}
          value={String(toUser)}
          disabled={running}
          onChange={(e) => {
            setToUser(Number(e.target.value));
            forgetRun();
          }}
          data-testid="match-to-user"
        >
          <option value="0">{tr("match_user_pick", undefined, "Pick a user")}</option>
          {result.to.users.map((u) => (
            <option key={u.uid} value={u.uid}>
              {userLabel(u)}
            </option>
          ))}
        </Select>
      </div>
      {toNote && <p className="mt-2 text-xs text-[var(--color-warn)]">{toNote}</p>}
      {toUser !== 0 && missing.length === 0 && !running && (
        <p className="mt-3 text-sm">{tr("match_saves_none", undefined, "No save is missing there.")}</p>
      )}
      {missing.length > 0 && !running && (
        <>
          <ul className="mt-3 max-h-56 list-disc space-y-0.5 overflow-y-auto ps-5 text-sm" data-testid="match-saves">
            {missing.map((s) => (
              <li key={s.path}>
                {nameOf(s.title_id)} <span className="text-xs text-[var(--color-muted)]">{formatBytes(s.size)}</span>
              </li>
            ))}
          </ul>
          <Button className="mt-3" onClick={copyAll} data-testid="match-copy-saves">
            {tr("match_copy_saves", { n: missing.length }, "Copy saves ({n})")}
          </Button>
        </>
      )}
      {run && <CopyRun run={run} targetName={targetName} onStop={() => stopSaveCopy(from, result.target)} />}
    </Card>
  );
}
