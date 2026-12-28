// Save sync (engine save_sync.rs): one user's saves kept the same on two PS5s. A pair is set up
// and checked here; where each save stands shows on its own row in Save Data (a chip, and the
// details under the row), so a game is listed once. Turn a game on to have it kept in step by the
// engine (save_sync_auto.rs). The save that gets replaced is always backed up first.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useOnChange } from "../../lib/useOnChange";
import { ArrowLeftRight, ChevronDown, RefreshCw, Trash2 } from "lucide-react";

import { Badge, Button, Checkbox, Select } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { profileInfo, type ProfileUser } from "../../api/ps5";
import {
  saveSyncApi,
  type AutoState,
  type AutoView,
  type SyncDirection,
  type SyncPair,
  type SyncRow,
  type SyncStatus,
} from "../../api/saveSync";
import { consoleAddr, hostOf } from "../../lib/addr";
import { formatAgo } from "../../lib/formatDate";
import { formatBytes } from "../../lib/format";
import { humanizeCaught } from "../../lib/humanizeError";
import { useRosterStore } from "../../state/roster";
import { useTr } from "../../state/lang";
import { notActivatedNote } from "./notActivated";
import { userHex } from "./saveUsers";
import { AutoSyncPanel } from "./SaveSyncAuto";
import {
  autoOf,
  canTurnOn,
  canKeepInStep,
  canSync,
  consoleName,
  defaultDirection,
  directionsFor,
  firstCopyOf,
  keptInStep,
  needsFirstStart,
  needsPick,
  otherSide,
  pickOther,
  sortRows,
  autoTone,
  statusTone,
} from "./saveSync";

type Tr = ReturnType<typeof useTr>;

function statusLabel(tr: Tr, s: SyncStatus, a: string, b: string): string {
  switch (s) {
    case "in_step":
      return tr("saves_sync_in_step", undefined, "In step");
    case "a_newer":
      return tr("saves_sync_newer", { console: a }, "Newer on {console}");
    case "b_newer":
      return tr("saves_sync_newer", { console: b }, "Newer on {console}");
    case "both_changed":
      return tr("saves_sync_both_changed", undefined, "Changed on both");
    case "first_time":
      return tr("saves_sync_first_time", undefined, "Not synced yet");
    case "only_on_a":
      return tr("saves_sync_only_on", { console: a }, "Only on {console}");
    case "only_on_b":
      return tr("saves_sync_only_on", { console: b }, "Only on {console}");
    case "excluded":
      return tr("saves_sync_excluded", undefined, "Left out");
    default:
      return tr("saves_sync_unavailable", undefined, "Not now");
  }
}

function reasonText(tr: Tr, row: SyncRow, a: string, b: string): string | null {
  const where = row.reason_side === "b" ? b : a;
  switch (row.reason) {
    case "offline":
      return tr("saves_sync_reason_offline", { console: where }, "{console} is off, resting or not answering.");
    case "settling":
      return tr("saves_sync_reason_settling", { console: where }, "{console} has just woken up. Try again in a minute.");
    case "running":
      return tr("saves_sync_reason_running", { console: where }, "The game is running on {console}. Close it first.");
    case "ps4":
      return tr("saves_sync_reason_ps4", undefined, "PS4 saves can't be copied to another console.");
    case "error":
      return row.last_error;
    default:
      return null;
  }
}

function SideLine({ tr, name, side }: { tr: Tr; name: string; side: SyncRow["a"] }) {
  if (!side) {
    return (
      <span className="text-[var(--color-muted)]">
        {tr("saves_sync_side_none", { console: name }, "{console}: no save")}
      </span>
    );
  }
  const changed = side.changed_ms
    ? tr("saves_sync_side_changed", { ago: formatAgo(side.changed_ms) }, "changed about {ago}")
    : null;
  return (
    <span>
      {name}: {formatBytes(side.size)}
      {changed ? <span className="text-[var(--color-muted)]"> · {changed}</span> : null}
    </span>
  );
}

/** A sync row's details, under its save in Save Data: both sides, why it can't go now,
 *  keeping in step, and sending it. */
function SyncDetails({
  row,
  a,
  b,
  pick,
  result,
  sending,
  busy,
  onPick,
  onSend,
  onExclude,
  auto,
  kept,
  firstCopy,
}: {
  row: SyncRow;
  a: string;
  b: string;
  pick: SyncDirection | undefined;
  result: { ok: boolean; error?: string } | undefined;
  /** This save is being sent now. */
  sending: boolean;
  /** Another copy of the pair is running. */
  busy: boolean;
  onPick: (d: SyncDirection | undefined) => void;
  onSend: (d: SyncDirection) => void;
  onExclude: (out: boolean) => void;
  /** Keeping in step: the switch and where it stands. */
  auto?: ReactNode;
  /** Kept in step: the engine copies it, so it isn't sent by hand. */
  kept?: boolean;
  /** A PS5 save the other user has none of: the one-time first copy, or why it can't be made. */
  firstCopy?: ReactNode;
}) {
  const tr = useTr();
  const sendTo = (d: SyncDirection) =>
    d === "a_to_b"
      ? tr("saves_sync_send_to", { console: b }, "Send to {console}")
      : tr("saves_sync_send_to", { console: a }, "Send to {console}");
  const first = needsFirstStart(row);
  const reason = reasonText(tr, row, a, b);
  const direction = pick ?? defaultDirection(row);
  return (
    <div
      className="flex flex-col gap-1.5 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface-2)] p-2 text-xs"
      data-testid="save-sync-details"
    >
      {row.status !== "excluded" && (
        <div className="flex flex-col gap-0.5 sm:flex-row sm:flex-wrap sm:gap-x-4">
          <SideLine tr={tr} name={a} side={row.a} />
          <SideLine tr={tr} name={b} side={row.b} />
        </div>
      )}
      {reason && <p className="text-[var(--color-muted)]">{reason}</p>}
      {first && firstCopy}
      {first && !firstCopy && (
        <p className="text-[var(--color-muted)]">
          {tr(
            "saves_sync_start_first",
            { console: first === "a" ? a : b },
            "Start the game once on {console} and save, then check again.",
          )}
        </p>
      )}
      {result && !result.ok && (
        <p className="text-[var(--color-bad)]">
          {result.error || tr("saves_sync_failed", undefined, "Couldn't send this save.")}
        </p>
      )}
      {result?.ok && <p className="text-[var(--color-good)]">{tr("saves_sync_sent", undefined, "Sent.")}</p>}
      {auto}
      <div className="flex flex-wrap items-center gap-2">
        {needsPick(row) && !kept && (
          <div className="min-w-0 flex-1 basis-[12rem]">
            <Select
              aria-label={tr("saves_sync_pick_label", undefined, "Which save to keep")}
              value={pick ?? ""}
              disabled={busy}
              onChange={(e) => onPick((e.target.value || undefined) as SyncDirection | undefined)}
              options={[
                { value: "", label: tr("saves_sync_pick_none", undefined, "Pick which to keep…") },
                ...directionsFor(row).map((d) => ({
                  value: d,
                  label:
                    d === "a_to_b"
                      ? tr("saves_sync_keep", { console: a }, "Keep {console}'s save")
                      : tr("saves_sync_keep", { console: b }, "Keep {console}'s save"),
                })),
              ]}
            />
          </div>
        )}
        {canSync(row) && !kept && (
          <Button
            variant="secondary"
            size="sm"
            loading={sending}
            disabled={busy || direction === null}
            onClick={() => direction && onSend(direction)}
            data-testid="save-sync-send-one"
          >
            {direction ? sendTo(direction) : tr("saves_sync_pick_first", undefined, "Pick which to keep")}
          </Button>
        )}
        <span className="flex-1" />
        {!kept && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => onExclude(row.status !== "excluded")}>
            {row.status === "excluded"
              ? tr("saves_sync_include", undefined, "Include")
              : tr("saves_sync_leave_out", undefined, "Leave out")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** A console user's name, else their id. */
function useUserName(host: string, uid: number): string {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    profileInfo(consoleAddr(host))
      .then((p) => {
        const u = p.users.find((x) => x.uid >>> 0 === uid >>> 0);
        if (live && u) setName(userLabel(u));
      })
      .catch(() => {
        // Offline: the id stands in.
      });
    return () => {
      live = false;
    };
  }, [host, uid]);
  return name ?? userHex(uid);
}

/** What Save Data needs of one console pair: where each save stands, and the pair's actions.
 *  Kept by {@link PairController}; the save rows and the settings read it. */
export interface PairSync {
  pair: SyncPair;
  /** This console's side of the pair, and the other one's. */
  here: "a" | "b";
  there: "a" | "b";
  a: string;
  b: string;
  /** Whose saves each side keeps in step (the id until the console names them). */
  aUser: string;
  bUser: string;
  thereName: string;
  rows: SyncRow[] | null;
  checking: boolean;
  busy: boolean;
  error: string | null;
  check: () => Promise<void>;
  remove: () => Promise<void>;
  setWake: (on: boolean) => Promise<void>;
  /** What keeping in step says of the row now (the last action's answer, else the check's);
   *  null when it isn't kept in step. */
  keptState: (r: SyncRow) => AutoState | null;
  /** The row's details: both sides, why not now, keeping in step, and its actions. */
  details: (r: SyncRow) => ReactNode;
}

/**
 * One console pair's sync, for Save Data: checks it when shown, keeps where each save stands and
 * runs the actions, and hands all of it to `onState` (null when it goes). It draws nothing but
 * its confirmations, so it lives as long as the screen, whatever is folded.
 */
export function PairController({
  pair,
  host,
  onState,
  onRemoved,
}: {
  pair: SyncPair;
  host: string;
  onState: (id: string, state: PairSync | null) => void;
  onRemoved: () => void;
}) {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const [current, setCurrent] = useState(pair);
  const [rows, setRows] = useState<SyncRow[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const busy = sending !== null;
  const [error, setError] = useState<string | null>(null);
  const [picks, setPicks] = useState<Record<string, SyncDirection | undefined>>({});
  const [results, setResults] = useState<Record<string, { ok: boolean; error?: string }>>({});
  const { confirm, dialog } = useConfirm();
  const a = consoleName(current.a.host, profiles);
  const b = consoleName(current.b.host, profiles);
  // "Keep in step on <the other console> (<its user>)", seen from the console shown.
  const there = otherSide(current, host);
  const here = there === "a" ? "b" : "a";
  const thereSide = there === "a" ? current.a : current.b;
  const thereName = there === "a" ? a : b;
  const thereUser = useUserName(thereSide.host, thereSide.user_id);
  const [autoBusy, setAutoBusy] = useState<string | null>(null);
  const [autoErrors, setAutoErrors] = useState<Record<string, string | undefined>>({});
  // What an action answered, shown until the next check.
  const [autoNow, setAutoNow] = useState<Record<string, AutoView | null | undefined>>({});
  const aUser = useUserName(current.a.host, current.a.user_id);
  const bUser = useUserName(current.b.host, current.b.user_id);
  const [firstBusy, setFirstBusy] = useState<string | null>(null);
  const [firstErrors, setFirstErrors] = useState<Record<string, string | undefined>>({});

  const check = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      const r = await saveSyncApi.status(current.id);
      setCurrent(r.pair);
      setRows(sortRows(r.rows));
      // A pick stays while its save still needs one.
      setPicks((p) => {
        const out: Record<string, SyncDirection | undefined> = {};
        for (const row of r.rows) if (p[row.key] && needsPick(row)) out[row.key] = p[row.key];
        return out;
      });
      setAutoNow({});
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setChecking(false);
    }
  }, [current.id]);

  // Checked once when shown, so each save's row says where it stands without a click.
  useEffect(() => {
    void check();
  }, [check]);

  /** Sends one save the way given; its answer shows under it. */
  const sendOne = async (key: string, direction: SyncDirection) => {
    setSending(key);
    setError(null);
    let done: { ok: boolean; error?: string };
    try {
      const r = await saveSyncApi.apply(current.id, [{ key, direction }]);
      done = r.results[0] ?? { ok: false };
    } catch (e) {
      done = { ok: false, error: humanizeCaught(e) };
    }
    setSending(null);
    await check();
    setResults((m) => ({ ...m, [key]: done }));
  };

  const exclude = async (key: string, out: boolean) => {
    const next = out ? [...new Set([...current.excluded, key])] : current.excluded.filter((k) => k !== key);
    try {
      const r = await saveSyncApi.setPair(current.a, current.b, next);
      setCurrent(r.pair);
      await check();
    } catch (e) {
      setError(humanizeCaught(e));
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: tr("saves_sync_stop_title", undefined, "Stop save sync?"),
      message: tr(
        "saves_sync_stop_body",
        { a, b },
        "{a} and {b} are no longer kept in step. The saves on both PS5s stay as they are.",
      ),
      confirmLabel: tr("saves_sync_stop", undefined, "Stop"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await saveSyncApi.removePair(current.id);
      onRemoved();
    } catch (e) {
      setError(humanizeCaught(e));
    }
  };

  /** One keep-in-step action on a save: its answer shown at once, the pair reloaded. */
  const autoAction = async (key: string, run: () => Promise<{ auto: AutoView | null }>) => {
    setAutoBusy(key);
    setAutoErrors((e) => ({ ...e, [key]: undefined }));
    try {
      const r = await run();
      setAutoNow((m) => ({ ...m, [key]: r.auto }));
      setCurrent((await saveSyncApi.view()).pairs.find((p) => p.id === current.id) ?? current);
    } catch (e) {
      setAutoErrors((m) => ({ ...m, [key]: humanizeCaught(e) }));
    } finally {
      setAutoBusy(null);
    }
  };

  const setWake = async (on: boolean) => {
    try {
      const r = await saveSyncApi.setPair(current.a, current.b, undefined, on);
      setCurrent(r.pair);
    } catch (e) {
      setError(humanizeCaught(e));
    }
  };

  const autoPanel = (r: SyncRow) => {
    const known = r.key in autoNow ? autoNow[r.key] : undefined;
    const view = known === undefined ? autoOf(r, current) : known;
    return (
      <AutoSyncPanel
        view={view}
        canTurnOn={canTurnOn(r)}
        onLabel={tr(
          "saves_sync_auto_on",
          { console: thereName, user: thereUser },
          "Keep this game's save in step on {console} ({user})",
        )}
        a={a}
        b={b}
        busy={autoBusy === r.key || busy}
        error={autoErrors[r.key] ?? null}
        onToggle={(on) => void autoAction(r.key, () => saveSyncApi.setAuto(current.id, r.key, on))}
        onSyncNow={() => void autoAction(r.key, () => saveSyncApi.syncNow(current.id, r.key))}
        onKeep={(side) => void autoAction(r.key, () => saveSyncApi.resolve(current.id, r.key, side))}
      />
    );
  };

  /** The one-time first copy, asked first: it adds a save the user did not make there. */
  const doFirstCopy = async (r: SyncRow, where: string, user: string) => {
    const ok = await confirm({
      title: tr("saves_sync_first_copy_title", { console: where }, "Copy this save to {console}?"),
      message: tr(
        "saves_sync_first_copy_body",
        { console: where, user },
        "{user} has no save of this game on {console}. It's copied there and made {user}'s. Nothing on {console} is replaced, and the save here stays as it is.",
      ),
      confirmLabel: tr("saves_sync_first_copy_go", undefined, "Copy"),
    });
    if (!ok) return;
    setFirstBusy(r.key);
    setFirstErrors((m) => ({ ...m, [r.key]: undefined }));
    try {
      await saveSyncApi.firstCopy(current.id, r.key, keptInStep(current, r.key));
      await check();
    } catch (e) {
      setFirstErrors((m) => ({ ...m, [r.key]: humanizeCaught(e) }));
    } finally {
      setFirstBusy(null);
    }
  };

  const firstCopyPanel = (r: SyncRow) => {
    const fc = firstCopyOf(r);
    if (!fc) return null;
    const where = fc.to === "a" ? a : b;
    const user = fc.to === "a" ? aUser : bUser;
    if (!fc.ok) {
      const why =
        fc.code === "old_helper"
          ? tr(
              "saves_sync_first_copy_old_helper",
              { console: where },
              "The PS5Upload helper on {console} is too old to make a save another user's. Update it there, then check again.",
            )
          : fc.code === "no_saved_data"
            ? tr(
                "saves_sync_first_copy_no_saved_data",
                { console: where, user },
                "{user} has never saved a PS5 game on {console}, so a save can't be added for them yet. Start any PS5 game once as {user} there and save, then check again.",
              )
            : fc.code === "no_backup_place"
              ? tr(
                  "saves_sync_first_copy_no_backup_place",
                  undefined,
                  "Choose a folder or a server for save backups first (Automatic backups): a copy of the save is kept there.",
                )
              : tr(
                  "saves_sync_start_first_user",
                  { console: where, user },
                  "Start the game once as {user} on {console} and save, then check again.",
                );
      return (
        <div className="flex flex-col gap-0.5">
          <p className="text-xs text-[var(--color-muted)]">{why}</p>
          {!fc.code && fc.why && <p className="text-xs text-[var(--color-muted)]">{fc.why}</p>}
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-1" data-testid="save-sync-first-copy">
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "saves_sync_first_copy_hint",
            { console: where, user },
            "{user} has no save of this game on {console} yet. It can be copied there once and made {user}'s; nothing there is replaced. After that it syncs like the others.",
          )}
        </p>
        <div>
          <Button
            variant="secondary"
            size="sm"
            loading={firstBusy === r.key}
            disabled={busy || (firstBusy !== null && firstBusy !== r.key)}
            onClick={() => void doFirstCopy(r, where, user)}
          >
            {tr("saves_sync_first_copy", { console: where, user }, "Copy to {console} ({user} has no save yet)")}
          </Button>
        </div>
        {firstErrors[r.key] && <p className="text-xs text-[var(--color-bad)]">{firstErrors[r.key]}</p>}
      </div>
    );
  };

  const keptState = (r: SyncRow): AutoState | null => {
    const known = r.key in autoNow ? autoNow[r.key] : undefined;
    return (known === undefined ? autoOf(r, current) : known)?.state ?? null;
  };
  const details = (r: SyncRow) => (
    <SyncDetails
      row={r}
      a={a}
      b={b}
      pick={picks[r.key]}
      result={results[r.key]}
      sending={sending === r.key}
      busy={busy}
      onPick={(d) => setPicks((p) => ({ ...p, [r.key]: d }))}
      onSend={(d) => void sendOne(r.key, d)}
      onExclude={(out) => void exclude(r.key, out)}
      auto={r.status === "excluded" ? null : autoPanel(r)}
      kept={autoOf(r, current) !== null}
      firstCopy={firstCopyPanel(r)}
    />
  );

  // Handed over whenever what it shows changes (the functions read this render's state).
  useEffect(() => {
    onState(pair.id, {
      pair: current,
      here,
      there,
      a,
      b,
      aUser,
      bUser,
      thereName,
      rows,
      checking,
      busy,
      error,
      check,
      remove,
      setWake,
      keptState,
      details,
    });
    // The functions are this render's; what they read is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair.id, current, rows, checking, sending, error, picks, results, autoNow, autoBusy, autoErrors, firstBusy, firstErrors, a, b, aUser, bUser, thereName, thereUser, tr]);
  useEffect(() => () => onState(pair.id, null), [pair.id, onState]);

  return dialog;
}

/** The pairs set up for the console shown, and a way to read them again. Null while unknown or
 *  when the engine has no save sync. */
export function useSyncPairs(host: string | null | undefined): {
  pairs: SyncPair[] | null;
  reload: () => Promise<void>;
} {
  const [all, setAll] = useState<SyncPair[] | null>(null);
  const reload = useCallback(async () => {
    try {
      setAll((await saveSyncApi.view()).pairs);
    } catch {
      // An engine before save sync: nothing to show.
      setAll(null);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  const h = host?.trim() ? hostOf(host.trim()) : null;
  const pairs = h && all ? all.filter((p) => hostOf(p.a.host) === h || hostOf(p.b.host) === h) : null;
  return { pairs, reload };
}

/** A save's place in a pair: a chip on its row that opens the details under it. A PS4 save
 *  can't be copied to another console, so it has none. */
export function SyncChip({
  sync,
  row,
  open,
  onToggle,
}: {
  sync: PairSync;
  row: SyncRow;
  open: boolean;
  onToggle: () => void;
}) {
  const tr = useTr();
  if (row.reason === "ps4") return null;
  const kept = sync.keptState(row);
  const label =
    kept === "conflict"
      ? tr("saves_sync_auto_conflict", undefined, "Conflict: choose")
      : statusLabel(tr, row.status, sync.a, sync.b);
  const tone = kept === "conflict" ? autoTone(kept) : statusTone(row.status);
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      title={tr("saves_sync_chip_hint", { console: sync.thereName }, "Save sync with {console}: show where it stands")}
      // Looks like what it is, a button: a ring on hover and an arrow that turns when open.
      className="group inline-flex cursor-pointer items-center rounded-full ring-1 ring-transparent transition hover:ring-[var(--color-accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)] aria-expanded:ring-[var(--color-accent)]"
      data-testid="save-sync-chip"
    >
      <Badge tone={tone} size="sm">
        <ArrowLeftRight size={10} aria-hidden className="me-1 inline" />
        {label}
        {kept !== null && kept !== "conflict" ? ` · ${tr("saves_sync_kept_short", undefined, "kept in step")}` : ""}
        <ChevronDown
          size={11}
          aria-hidden
          className={`ms-1 inline transition-transform ${open ? "rotate-180" : ""}`}
        />
      </Badge>
    </button>
  );
}

/** Save sync's settings, in Save Data's settings: each pair of the console shown (Check now,
 *  Stop, waking a resting PS5) and setting one up. Where each save stands is on its row. */
export function SaveSyncSettings({
  host,
  pairs,
  syncs,
  onChanged,
}: {
  host: string;
  pairs: SyncPair[];
  syncs: ReadonlyMap<string, PairSync>;
  onChanged: () => void;
}) {
  const tr = useTr();
  const [setup, setSetup] = useState(false);
  return (
    <section
      className="rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] p-4"
      data-testid="save-sync"
    >
      <header className="mb-1 flex flex-wrap items-center gap-2">
        <ArrowLeftRight size={14} />
        <h3 className="flex-1 basis-[8rem] text-sm font-semibold">{tr("saves_sync_title", undefined, "Save sync")}</h3>
        {pairs.length > 0 && !setup && (
          <Button variant="ghost" size="sm" onClick={() => setSetup(true)}>
            {tr("saves_sync_add_another", undefined, "Add another")}
          </Button>
        )}
      </header>
      <p className="mb-3 text-xs text-[var(--color-muted)]">
        {tr(
          "saves_sync_note_rows",
          undefined,
          "Keep a user's saves the same on two PS5s. Each save below shows where it stands; open it to send it, pick a side, or keep the game in step: after you close it, its newer save is copied to the other PS5. The save that gets replaced is always backed up first.",
        )}
      </p>
      <div className="flex flex-col gap-3">
        {pairs.map((p) => {
          const s = syncs.get(p.id);
          return (
            <div
              key={p.id}
              className="flex flex-col gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] p-3"
              data-testid="save-sync-pair"
            >
              <div className="flex flex-wrap items-center gap-2">
                <ArrowLeftRight size={14} aria-hidden className="shrink-0" />
                <span className="min-w-0 flex-1 basis-[10rem] text-sm font-medium">
                  {!s
                    ? "…"
                    : s.aUser === s.bUser
                    ? tr(
                        "saves_sync_pair_one_user",
                        { user: s.aUser, a: s.a, b: s.b },
                        "{user}'s saves on {a} and {b}",
                      )
                    : tr(
                        "saves_sync_pair_users",
                        { aUser: s.aUser, a: s.a, bUser: s.bUser, b: s.b },
                        "{aUser} on {a} and {bUser} on {b}",
                      )}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<RefreshCw size={12} />}
                  loading={s?.checking}
                  disabled={!s || s.busy}
                  onClick={() => void s?.check()}
                >
                  {tr("saves_sync_check", undefined, "Check now")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={<Trash2 size={12} />}
                  disabled={!s || s.busy}
                  onClick={() => void s?.remove()}
                >
                  {tr("saves_sync_stop", undefined, "Stop")}
                </Button>
              </div>
              {s?.error && <p className="text-xs text-[var(--color-bad)]">{s.error}</p>}
              <Checkbox
                checked={!!(s?.pair ?? p).wake}
                disabled={!s || s.busy}
                onChange={(on) => void s?.setWake(on)}
                label={tr("saves_sync_auto_wake", undefined, "Wake a resting PS5 to take a waiting save")}
                hint={tr(
                  "saves_sync_auto_wake_hint",
                  undefined,
                  "Off: a PS5 in rest is never woken, and the save waits until it's back. Waking needs the PS5 paired for Remote Play.",
                )}
              />
              <p className="text-xs text-[var(--color-muted)]">
                {tr(
                  "saves_sync_times_note",
                  undefined,
                  "Times are when this app first saw the change, so they are approximate.",
                )}
              </p>
            </div>
          );
        })}
        {(pairs.length === 0 || setup) && (
          <PairSetup
            host={host}
            onAdded={() => {
              setSetup(false);
              onChanged();
            }}
            onCancel={pairs.length > 0 ? () => setSetup(false) : undefined}
          />
        )}
      </div>
    </section>
  );
}

function userLabel(u: ProfileUser): string {
  return u.username.trim() || userHex(u.uid);
}

/** "Keep in step with another PS5": this console's user, the other console and its user. */
function PairSetup({
  host,
  onAdded,
  onCancel,
}: {
  host: string;
  onAdded: () => void;
  /** Shown as Cancel when the form was opened from "Add another". */
  onCancel?: () => void;
}) {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const others = profiles.filter((p) => hostOf(p.host) !== hostOf(host));
  const [hereUsers, setHereUsers] = useState<ProfileUser[]>([]);
  const [here, setHere] = useState("");
  const [picked, setOther] = useState(others[0] ? hostOf(others[0].host) : "");
  const other = pickOther(
    picked,
    others.map((p) => hostOf(p.host)),
  );
  const [thereUsers, setThereUsers] = useState<ProfileUser[] | null>(null);
  const [there, setThere] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [otherDown, setOtherDown] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    profileInfo(consoleAddr(host))
      .then((p) => {
        if (!live) return;
        setHereUsers(p.users);
        // The user at the console, else the first.
        const atConsole = p.users.find((u) => u.uid >>> 0 === p.uid >>> 0) ?? p.users[0];
        // Read again each time the screen is shown: a user picked by hand stays picked.
        setHere((cur) =>
          p.users.some((u) => String(u.uid >>> 0) === cur) ? cur : atConsole ? String(atConsole.uid >>> 0) : "",
        );
      })
      .catch((e) => live && setError(humanizeCaught(e)));
    return () => {
      live = false;
    };
  }, [host]);

  useOnChange(other, () => {
    setThereUsers(null);
    // The user picked on the console before is not one on this console.
    setThere("");
  });
  useEffect(() => {
    if (!other) return;
    let live = true;
    setOtherDown(false);
    profileInfo(consoleAddr(other))
      .then((p) => {
        if (!live) return;
        setThereUsers(p.users);
        setThere((cur) =>
          p.users.some((u) => String(u.uid >>> 0) === cur) ? cur : String((p.users[0]?.uid ?? p.uid) >>> 0),
        );
      })
      .catch(() => {
        if (!live) return;
        setThereUsers([]);
        setOtherDown(true);
      });
    return () => {
      live = false;
    };
  }, [other]);

  if (others.length === 0) {
    return (
      <p className="text-xs text-[var(--color-muted)]">
        {tr("saves_sync_no_other", undefined, "Add your other PS5 under Consoles first.")}
      </p>
    );
  }
  const add = async () => {
    setSaving(true);
    setError(null);
    try {
      await saveSyncApi.setPair(
        { host: hostOf(host), user_id: Number(here) },
        { host: other, user_id: Number(there) },
      );
      onAdded();
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setSaving(false);
    }
  };
  const opts = (users: readonly ProfileUser[]) =>
    users.map((u) => ({ value: String(u.uid >>> 0), label: userLabel(u) }));
  return (
    <div className="flex flex-col gap-2" data-testid="save-sync-setup">
      <p className="text-sm font-medium">{tr("saves_sync_setup", undefined, "Keep in step with another PS5")}</p>
      <div className="grid gap-2 sm:grid-cols-3">
        <Select
          label={tr("saves_sync_user_here", undefined, "User on this PS5")}
          value={here}
          onChange={(e) => setHere(e.target.value)}
          options={opts(hereUsers)}
          hint={notActivatedNote(hereUsers.find((u) => String(u.uid >>> 0) === here), tr)}
        />
        <Select
          label={tr("saves_sync_other_console", undefined, "Other PS5")}
          value={other}
          onChange={(e) => setOther(e.target.value)}
          options={others.map((p) => ({ value: hostOf(p.host), label: p.name || hostOf(p.host) }))}
        />
        <Select
          label={tr("saves_sync_user_there", undefined, "User there")}
          value={there}
          disabled={!thereUsers || thereUsers.length === 0}
          onChange={(e) => setThere(e.target.value)}
          options={opts(thereUsers ?? [])}
          hint={notActivatedNote(thereUsers?.find((u) => String(u.uid >>> 0) === there), tr)}
        />
      </div>
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "saves_sync_setup_note",
          undefined,
          "Every PS5 and emulator save both users have is included; you can leave some out after a check. PS4 saves can't be copied to another console.",
        )}
      </p>
      {otherDown && (
        <p className="text-xs text-[var(--color-bad)]">
          {tr(
            "saves_sync_other_offline",
            { console: consoleName(other, profiles) },
            "{console} isn't answering. Turn it on and try again.",
          )}
        </p>
      )}
      {error && <p className="text-xs text-[var(--color-bad)]">{error}</p>}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          loading={saving}
          disabled={!canKeepInStep({ host, here, other, there })}
          onClick={() => void add()}
        >
          {tr("saves_sync_add", undefined, "Keep in step")}
        </Button>
      </div>
    </div>
  );
}
