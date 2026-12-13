// Save sync (engine save_sync.rs): one user's saves kept the same on two PS5s. Set up a pair,
// Check now, and send the saves that changed, or turn a game on to have it kept in step by the
// engine (save_sync_auto.rs). The save that gets replaced is always backed up first.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useOnChange } from "../../lib/useOnChange";
import { ArrowLeftRight, ChevronRight, RefreshCw, Trash2 } from "lucide-react";

import { Badge, Button, Checkbox, Select } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { profileInfo, type ProfileUser } from "../../api/ps5";
import {
  saveSyncApi,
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
import { useSaveGameName } from "./gameNames";
import { userHex } from "./saveUsers";
import { AutoSyncPanel } from "./SaveSyncAuto";
import { groupSyncRows, matchesQuery, type SyncGroup } from "./saveList";
import {
  applyItems,
  autoOf,
  canTurnOn,
  canKeepInStep,
  canSync,
  carriedChoices,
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

function SyncRowView({
  row,
  a,
  b,
  selected,
  pick,
  result,
  busy,
  onSelect,
  onPick,
  onExclude,
  auto,
  kept,
  firstCopy,
  query = "",
}: {
  row: SyncRow;
  a: string;
  b: string;
  selected: boolean;
  pick: SyncDirection | undefined;
  result: { ok: boolean; error?: string } | undefined;
  busy: boolean;
  onSelect: (on: boolean) => void;
  onPick: (d: SyncDirection | undefined) => void;
  onExclude: (out: boolean) => void;
  /** Keeping in step: the switch and where it stands. */
  auto?: ReactNode;
  /** Kept in step: the engine copies it, so it isn't picked by hand. */
  kept?: boolean;
  /** A PS5 save the other user has none of: the one-time first copy, or why it can't be made. */
  firstCopy?: ReactNode;
  /** The Save Data search: a game it doesn't match is not shown. */
  query?: string;
}) {
  const tr = useTr();
  const named = useSaveGameName(row.title_id).name;
  const game = named ?? row.title_id;
  const sendTo = (d: SyncDirection) =>
    d === "a_to_b"
      ? tr("saves_sync_send_to", { console: b }, "Send to {console}")
      : tr("saves_sync_send_to", { console: a }, "Send to {console}");
  const first = needsFirstStart(row);
  const reason = reasonText(tr, row, a, b);
  const direction = pick ?? defaultDirection(row);
  if (!matchesQuery([named, row.title_id], query)) return null;
  return (
    <li className="flex flex-col gap-1 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface)] p-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 basis-[10rem] truncate font-medium" title={row.title_id}>
          {game}
        </span>
        <Badge tone={statusTone(row.status)} size="sm">
          {statusLabel(tr, row.status, a, b)}
        </Badge>
      </div>
      {row.status !== "excluded" && (
        <div className="flex flex-col gap-0.5 text-xs sm:flex-row sm:flex-wrap sm:gap-x-4">
          <SideLine tr={tr} name={a} side={row.a} />
          <SideLine tr={tr} name={b} side={row.b} />
        </div>
      )}
      {reason && <p className="text-xs text-[var(--color-muted)]">{reason}</p>}
      {first && firstCopy}
      {first && !firstCopy && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "saves_sync_start_first",
            { console: first === "a" ? a : b },
            "Start the game once on {console} and save, then check again.",
          )}
        </p>
      )}
      {result && !result.ok && (
        <p className="text-xs text-[var(--color-bad)]">
          {result.error || tr("saves_sync_failed", undefined, "Couldn't send this save.")}
        </p>
      )}
      {result?.ok && (
        <p className="text-xs text-[var(--color-good)]">{tr("saves_sync_sent", undefined, "Sent.")}</p>
      )}
      {auto}
      <div className="flex flex-wrap items-center gap-2">
        {canSync(row) && !kept && (
          <Checkbox
            checked={selected && direction !== null}
            disabled={busy || direction === null}
            onChange={onSelect}
            label={direction ? sendTo(direction) : tr("saves_sync_pick_first", undefined, "Pick which to keep")}
          />
        )}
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
        <span className="flex-1" />
        {!kept && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => onExclude(row.status !== "excluded")}>
            {row.status === "excluded"
              ? tr("saves_sync_include", undefined, "Include")
              : tr("saves_sync_leave_out", undefined, "Leave out")}
          </Button>
        )}
      </div>
    </li>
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

function PairView({
  pair,
  host,
  onRemoved,
  query,
}: {
  pair: SyncPair;
  host: string;
  onRemoved: () => void;
  query: string;
}) {
  const tr = useTr();
  // The games that need nothing now are folded away, so the ones that do are seen; a search
  // looks through all of them.
  const [unfolded, setUnfolded] = useState<Record<SyncGroup, boolean>>({ needs_you: true, not_synced: false, settled: false });
  const profiles = useRosterStore((s) => s.profiles);
  const [current, setCurrent] = useState(pair);
  const [rows, setRows] = useState<SyncRow[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [picks, setPicks] = useState<Record<string, SyncDirection | undefined>>({});
  const [results, setResults] = useState<Record<string, { ok: boolean; error?: string }>>({});
  const { confirm, dialog } = useConfirm();
  const a = consoleName(current.a.host, profiles);
  const b = consoleName(current.b.host, profiles);
  // "Keep in step on <the other console> (<its user>)", seen from the console shown.
  const there = otherSide(current, host);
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

  // What is on screen now, for `check` (which reads the list again around the user's choices).
  const shown = useRef({ rows, selected, picks });
  useEffect(() => {
    shown.current = { rows, selected, picks };
  }, [rows, selected, picks]);

  const check = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      const r = await saveSyncApi.status(current.id);
      const kept = carriedChoices(shown.current.rows, shown.current.selected, shown.current.picks, r.rows);
      setCurrent(r.pair);
      setRows(sortRows(r.rows));
      setSelected(kept.selected);
      setPicks(kept.picks);
      setAutoNow({});
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setChecking(false);
    }
  }, [current.id]);

  // Checked once when shown, so the saves are listed without a click.
  useEffect(() => {
    void check();
  }, [check]);

  const sync = async () => {
    if (!rows) return;
    const items = applyItems(rows, selected, picks);
    setBusy(true);
    setError(null);
    const done: Record<string, { ok: boolean; error?: string }> = {};
    // One at a time, so each finished one shows at once.
    for (const item of items) {
      try {
        const r = await saveSyncApi.apply(current.id, [item]);
        done[item.key] = r.results[0] ?? { ok: false };
      } catch (e) {
        done[item.key] = { ok: false, error: humanizeCaught(e) };
      }
      setResults({ ...done });
    }
    setBusy(false);
    await check();
    setResults(done);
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

  const count = rows ? applyItems(rows, selected, picks).length : 0;
  const searching = query.trim() !== "";
  // What keeping in step says now: the last action's answer, else the check's.
  const keptState = (r: SyncRow) => {
    const known = r.key in autoNow ? autoNow[r.key] : undefined;
    return (known === undefined ? autoOf(r, current) : known)?.state ?? null;
  };
  const groups = groupSyncRows(rows ?? [], keptState);
  const rowView = (r: SyncRow) => (
    <SyncRowView
      key={r.key}
      row={r}
      a={a}
      b={b}
      selected={selected.has(r.key)}
      pick={picks[r.key]}
      result={results[r.key]}
      busy={busy}
      onSelect={(on) =>
        setSelected((s) => {
          const n = new Set(s);
          if (on) n.add(r.key);
          else n.delete(r.key);
          return n;
        })
      }
      onPick={(d) => {
        setPicks((p) => ({ ...p, [r.key]: d }));
        setSelected((s) => {
          const n = new Set(s);
          if (d) n.add(r.key);
          else n.delete(r.key);
          return n;
        });
      }}
      onExclude={(out) => void exclude(r.key, out)}
      auto={r.status === "excluded" ? null : autoPanel(r)}
      kept={autoOf(r, current) !== null}
      firstCopy={firstCopyPanel(r)}
      query={query}
    />
  );
  return (
    <div className="flex flex-col gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] p-3" data-testid="save-sync-pair">
      {dialog}
      <div className="flex flex-wrap items-center gap-2">
        <ArrowLeftRight size={14} aria-hidden className="shrink-0" />
        <span className="min-w-0 flex-1 basis-[10rem] text-sm font-medium">
          {tr("saves_sync_pair_name", { a, b }, "{a} and {b}")}
        </span>
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<RefreshCw size={12} />}
          loading={checking}
          disabled={busy}
          onClick={() => void check()}
        >
          {tr("saves_sync_check", undefined, "Check now")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<Trash2 size={12} />}
          disabled={busy}
          onClick={() => void remove()}
        >
          {tr("saves_sync_stop", undefined, "Stop")}
        </Button>
      </div>
      {error && <p className="text-xs text-[var(--color-bad)]">{error}</p>}
      <Checkbox
        checked={!!current.wake}
        disabled={busy}
        onChange={(on) => void setWake(on)}
        label={tr("saves_sync_auto_wake", undefined, "Wake a resting PS5 to take a waiting save")}
        hint={tr(
          "saves_sync_auto_wake_hint",
          undefined,
          "Off: a PS5 in rest is never woken, and the save waits until it's back. Waking needs the PS5 paired for Remote Play.",
        )}
      />
      {rows && rows.length === 0 && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr("saves_sync_none", undefined, "No saves on either console for these users.")}
        </p>
      )}
      {rows && rows.length > 0 && (
        <>
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "saves_sync_times_note",
              undefined,
              "Times are when this app first saw the change, so they are approximate.",
            )}
          </p>
          {(["needs_you", "not_synced", "settled"] as const).map((g) => {
            const list = groups[g];
            if (list.length === 0) return null;
            const open = unfolded[g] || searching;
            return (
              <div key={g} className="flex flex-col gap-1.5" data-testid={`save-sync-group-${g}`}>
                {/* While searching, only the matching games show: a count of the whole group would
                    not match what is listed. */}
                {g !== "needs_you" && !searching && (
                  <button
                    type="button"
                    aria-expanded={open}
                    disabled={searching}
                    onClick={() => setUnfolded((m) => ({ ...m, [g]: !m[g] }))}
                    className="flex items-center gap-1.5 self-start rounded-md py-0.5 text-xs text-[var(--color-muted)] hover:text-[var(--color-text)] disabled:hover:text-[var(--color-muted)]"
                  >
                    <ChevronRight
                      size={12}
                      aria-hidden
                      className={`transition-transform rtl:rotate-180 ${open ? "rotate-90 rtl:rotate-90" : ""}`}
                    />
                    {g === "not_synced"
                      ? tr("saves_sync_group_not_synced", { count: list.length }, "Not synced yet ({count})")
                      : tr("saves_sync_group_settled", { count: list.length }, "In step or left out ({count})")}
                  </button>
                )}
                {open && <ul className="flex flex-col gap-1.5">{list.map(rowView)}</ul>}
              </div>
            );
          })}
          {groups.needs_you.length === 0 && !searching && (
            <p className="text-xs text-[var(--color-muted)]" data-testid="save-sync-nothing-needed">
              {tr("saves_sync_nothing_needed", undefined, "No changed saves wait for you.")}
            </p>
          )}
          <div className="flex justify-end">
            <Button variant="primary" size="sm" loading={busy} disabled={count === 0} onClick={() => void sync()}>
              {tr("saves_sync_selected", { count }, "Sync selected ({count})")}
            </Button>
          </div>
        </>
      )}
    </div>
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

/** The Saves screen's "Save sync" section, for the console shown. */
export default function SaveSyncCard({ host, query = "" }: { host: string; query?: string }) {
  const tr = useTr();
  const [pairs, setPairs] = useState<SyncPair[] | null>(null);
  const [setup, setSetup] = useState(false);
  const load = useCallback(async () => {
    try {
      setPairs((await saveSyncApi.view()).pairs);
    } catch {
      // An engine before save sync: no section.
      setPairs(null);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  if (!pairs) return null;
  const mine = pairs.filter((p) => hostOf(p.a.host) === hostOf(host) || hostOf(p.b.host) === hostOf(host));
  return (
    <section
      className="mb-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] p-4"
      data-testid="save-sync"
    >
      <header className="mb-1 flex flex-wrap items-center gap-2">
        <ArrowLeftRight size={14} />
        <h3 className="flex-1 basis-[8rem] text-sm font-semibold">{tr("saves_sync_title", undefined, "Save sync")}</h3>
        {mine.length > 0 && !setup && (
          <Button variant="ghost" size="sm" onClick={() => setSetup(true)}>
            {tr("saves_sync_add_another", undefined, "Add another")}
          </Button>
        )}
      </header>
      <p className="mb-3 text-xs text-[var(--color-muted)]">
        {tr(
          "saves_sync_note_auto",
          undefined,
          "Keep a user's saves the same on two PS5s. Turn on keeping in step for a game, and after you close it its newer save is copied to the other PS5; when both changed, you pick. Other saves are copied only when you say so. The save that gets replaced is always backed up first.",
        )}
      </p>
      <div className="flex flex-col gap-3">
        {mine.map((p) => (
          <PairView key={p.id} pair={p} host={host} query={query} onRemoved={() => void load()} />
        ))}
        {(mine.length === 0 || setup) && (
          <PairSetup
            host={host}
            onAdded={() => {
              setSetup(false);
              void load();
            }}
            onCancel={mine.length > 0 ? () => setSetup(false) : undefined}
          />
        )}
      </div>
    </section>
  );
}
