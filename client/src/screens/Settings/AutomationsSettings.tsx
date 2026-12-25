// Settings › Automations (engine automations.rs): "at 2:00, wake the PS5, install what is new in
// this folder, back up the saves, then put it to rest", with no window open.

import { useEffect, useState } from "react";

import {
  addAutomation,
  AutomationError,
  changeAutomation,
  listAutomations,
  removeAutomation,
  runAutomation,
  stopAutomation,
  thisZone,
  type Automation,
  type AutomationInput,
  type AutomationRun,
  type AutomationStep,
  type AutomationStepResult,
} from "../../api/automations";
import { Button, Input, Select, Toggle } from "../../components";
import { BrowseButton } from "../../components/BrowseButton";
import { hostOf } from "../../lib/addr";
import { formatDate } from "../../lib/formatDate";
import { humanizeCaught } from "../../lib/humanizeError";
import { usePoll } from "../../lib/usePoll";
import { useLangStore, useTr } from "../../state/lang";
import { useRosterStore } from "../../state/roster";

type Tr = ReturnType<typeof useTr>;

/** How often the list is read again, so a run under way is followed. */
const REFRESH_MS = 5_000;

function stepName(what: string, tr: Tr): string {
  switch (what) {
    case "wake":
      return tr("auto_step_wake", undefined, "Wake the PS5");
    case "install_folder":
      return tr("auto_step_install", undefined, "Install new packages from a folder");
    case "run_queue":
      return tr("auto_step_queue", undefined, "Run what waits in this computer's own queue");
    case "back_up_saves":
      return tr("auto_step_backup", undefined, "Back up saves");
    case "rest":
      return tr("auto_step_rest", undefined, "Put the PS5 in rest mode");
    default:
      return what;
  }
}

/** How one step went, in a few words. */
export function resultText(r: AutomationStepResult, tr: Tr): string {
  const d = r.detail ?? "";
  switch (r.code) {
    case "awake":
      return tr("auto_res_awake", undefined, "The PS5 woke up");
    case "awake_already":
      return tr("auto_res_awake_already", undefined, "The PS5 was already on");
    case "no_wake":
      return tr("auto_res_no_wake", undefined, "The PS5 did not wake up. Waking needs Remote Play set up with it in PS5Upload.");
    case "installed":
      return tr("auto_res_installed", { count: d }, `Installed: ${d}`);
    case "nothing_new":
      return tr("auto_res_nothing_new", undefined, "Nothing new in the folder");
    case "nothing_waiting":
      return tr("auto_res_nothing_waiting", undefined, "Nothing was waiting");
    case "some_failed":
      return tr("auto_res_some_failed", { detail: d }, `Not everything was installed (${d})`);
    case "backed_up":
      return tr("auto_res_backed_up", { count: d }, `Saves backed up: ${d}`);
    case "backup":
      return tr("auto_res_backup", { detail: d }, `Saves not backed up: ${d}`);
    case "resting":
      return tr("auto_res_resting", undefined, "The PS5 is in rest mode");
    case "resting_already":
      return tr("auto_res_resting_already", undefined, "The PS5 was already resting");
    case "game_open":
      return tr("auto_res_game_open", undefined, "Left on: a game is open");
    case "friends_playing":
      return tr("auto_res_friends", undefined, "Left on: friends are playing");
    case "busy":
      return tr("auto_res_busy", undefined, "Left on: something is still being copied or installed");
    case "left_awake":
      return tr("auto_res_left_awake", undefined, "Left on: could not tell whether it is in use");
    case "folder":
      return tr("auto_res_folder", { detail: d }, `The folder could not be read (${d})`);
    case "too_long":
      return tr("auto_res_too_long", undefined, "It took too long");
    case "stopped":
      return tr("auto_res_stopped", undefined, "Stopped");
    default:
      return d || r.code;
  }
}

function runText(run: AutomationRun, tr: Tr): string {
  const at = formatDate(run.started_unix * 1000);
  switch (run.outcome) {
    case "done":
      return tr("auto_run_done", { time: at }, `Last run: done, ${at}`);
    case "failed":
      return tr("auto_run_failed", { time: at }, `Last run: not everything worked, ${at}`);
    case "stopped":
      return tr("auto_run_stopped", { time: at }, `Last run: stopped, ${at}`);
    case "missed":
      return tr("auto_run_missed", { time: at }, `Missed ${at}: PS5Upload was not running`);
  }
}

function errorText(e: unknown, tr: Tr): string {
  switch (e instanceof AutomationError ? e.code : "") {
    case "steps":
      return tr("auto_err_steps", undefined, "Pick at least one thing to do.");
    case "folder":
      return tr("auto_err_folder", undefined, "Pick a folder on the computer PS5Upload runs on.");
    case "time":
      return tr("auto_err_time", undefined, "Enter a time.");
    case "busy":
      return tr("auto_err_busy", undefined, "An automation is already running for this PS5.");
    default:
      return humanizeCaught(e);
  }
}

/** Sunday first, in the app's language. */
export function weekdays(lang: string): string[] {
  const f = new Intl.DateTimeFormat(lang, { weekday: "short", timeZone: "UTC" });
  // 2026-02-01 is a Sunday.
  return Array.from({ length: 7 }, (_, i) => f.format(new Date(Date.UTC(2026, 1, 1 + i))));
}

export interface Draft {
  name: string;
  console: string;
  time: string;
  days: number[];
  /** One day only (YYYY-MM-DD), as an AI agent or the API may have set it. */
  date?: string;
  wake: boolean;
  install: boolean;
  folder: string;
  queue: boolean;
  backup: boolean;
  rest: boolean;
}

export function draftOf(a: Automation | null, console: string): Draft {
  const has = (what: AutomationStep["do"]) => a?.steps.some((s) => s.do === what) ?? false;
  const folder = a?.steps.find((s) => s.do === "install_folder");
  return {
    name: a?.name ?? "",
    console: hostOf(a?.console ?? console),
    time: a?.when.time ?? "02:00",
    days: a?.when.days ?? [],
    ...(a?.when.date ? { date: a.when.date } : {}),
    wake: a ? has("wake") : true,
    install: has("install_folder"),
    folder: folder?.do === "install_folder" ? folder.path : "",
    queue: has("run_queue"),
    backup: a ? has("back_up_saves") : true,
    rest: a ? has("rest") : true,
  };
}

/** The steps always run in the order that makes sense: awake first, rest last. */
export function inputOf(d: Draft, zone: string): AutomationInput {
  const steps: AutomationStep[] = [];
  if (d.wake) steps.push({ do: "wake" });
  if (d.install) steps.push({ do: "install_folder", path: d.folder.trim() });
  if (d.queue) steps.push({ do: "run_queue" });
  if (d.backup) steps.push({ do: "back_up_saves" });
  if (d.rest) steps.push({ do: "rest" });
  // All seven days is every day.
  const days = d.days.length === 7 ? [] : [...d.days].sort((a, b) => a - b);
  return { name: d.name.trim(), console: d.console, when: { time: d.time, days, zone, ...(d.date && days.length === 0 ? { date: d.date } : {}) }, steps };
}

/** The PS5s to pick from. One the automation has that is not on the list (any more) is an option of its
 *  own: without it the first PS5 showed as picked, and saving kept the address nobody saw. */
export function consoleOptions(
  profiles: readonly { host: string; name: string }[],
  current: string,
): { value: string; label: string }[] {
  const options = profiles.map((p) => ({ value: hostOf(p.host), label: p.name }));
  return !current || options.some((o) => o.value === current) ? options : [{ value: current, label: current }, ...options];
}

export function AutomationsSettings() {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const profiles = useRosterStore((s) => s.profiles);
  const [list, setList] = useState<Automation[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<{ id: string; text: string } | null>(null);

  const reload = async () => {
    try {
      setList(await listAutomations());
      setError(null);
    } catch (e) {
      setError(humanizeCaught(e));
    }
  };
  usePoll(reload, REFRESH_MS, { duringTransfers: true });

  const run = async (id: string, work: () => Promise<unknown>) => {
    setNote(null);
    try {
      await work();
      await reload();
    } catch (e) {
      setNote({ id, text: errorText(e, tr) });
    }
  };
  const nameOf = (host: string) => profiles.find((p) => hostOf(p.host) === hostOf(host))?.name ?? host;
  const names = weekdays(lang);

  return (
    <div className="space-y-3 text-sm" data-testid="automations-settings">
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "auto_intro",
          undefined,
          "PS5Upload does these by itself at the time you pick, even with this window closed. The computer (or NAS) it runs on has to be on. A PS5 is never put in rest mode while a game is open, friends are playing or something is still being installed.",
        )}
      </p>
      {error && (
        <p role="alert" className="text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
      {list?.map((a) =>
        editing === a.id ? (
          <AutomationForm
            key={a.id}
            automation={a}
            onCancel={() => setEditing(null)}
            onSave={async (input) => {
              await changeAutomation(a.id, input);
              await reload();
              setEditing(null);
            }}
          />
        ) : (
          <div
            key={a.id}
            data-testid="automation"
            className="space-y-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3"
          >
            <Toggle
              checked={a.enabled}
              onChange={(on) => void run(a.id, () => changeAutomation(a.id, { enabled: on }))}
              label={a.name || a.steps.map((s) => stepName(s.do, tr)).join(", ")}
              hint={[
                a.when.time,
                a.when.date
                  ? formatDate(new Date(`${a.when.date}T12:00`).getTime(), "date", lang)
                  : a.when.days.length === 0
                  ? tr("auto_every_day", undefined, "every day")
                  : a.when.days.map((d) => names[d]).join(", "),
                nameOf(a.console),
              ].join(" · ")}
            />
            {a.running && (
              <p role="status" className="text-xs text-[var(--color-accent)]">
                {tr("auto_running", undefined, "Running now…")}
              </p>
            )}
            {a.runs[0] && !a.running && (
              <details className="text-xs text-[var(--color-muted)]">
                <summary className="cursor-pointer">{runText(a.runs[0], tr)}</summary>
                <ul className="mt-1 space-y-0.5 ps-4">
                  {a.runs[0].steps.map((s, i) => (
                    <li key={i} className={s.ok ? "" : "text-[var(--color-bad)]"}>
                      {resultText(s, tr)}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="flex flex-wrap gap-2">
              {a.running ? (
                <Button size="sm" onClick={() => void run(a.id, () => stopAutomation(a.id))}>
                  {tr("auto_stop", undefined, "Stop after this step")}
                </Button>
              ) : (
                <Button size="sm" onClick={() => void run(a.id, () => runAutomation(a.id))}>
                  {tr("auto_run_now", undefined, "Run now")}
                </Button>
              )}
              <Button size="sm" variant="ghost" disabled={a.running} onClick={() => setEditing(a.id)}>
                {tr("alerts_edit", undefined, "Change")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void run(a.id, () => removeAutomation(a.id))}>
                {tr("remove", undefined, "Remove")}
              </Button>
            </div>
            {note?.id === a.id && (
              <p role="alert" className="text-xs text-[var(--color-bad)]">
                {note.text}
              </p>
            )}
          </div>
        ),
      )}
      {editing === "new" ? (
        <AutomationForm
          automation={null}
          onCancel={() => setEditing(null)}
          onSave={async (input) => {
            await addAutomation(input);
            await reload();
            setEditing(null);
          }}
        />
      ) : (
        list && (
          <Button size="sm" variant="primary" disabled={profiles.length === 0} onClick={() => setEditing("new")}>
            {tr("auto_add", undefined, "Add an automation")}
          </Button>
        )
      )}
    </div>
  );
}

function AutomationForm({
  automation,
  onSave,
  onCancel,
}: {
  automation: Automation | null;
  onSave: (input: AutomationInput) => Promise<void>;
  onCancel: () => void;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const profiles = useRosterStore((s) => s.profiles);
  const active = useRosterStore((s) => s.active_id);
  const [d, setD] = useState<Draft>(() =>
    draftOf(automation, (profiles.find((p) => p.id === active) ?? profiles[0])?.host ?? ""),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zone, setZone] = useState(automation?.when.zone ?? "");
  useEffect(() => {
    // The zone this automation was made in stays, also when it is changed from somewhere else.
    if (!zone) setZone(thisZone());
  }, [zone]);
  const set = (p: Partial<Draft>) => {
    setD((cur) => ({ ...cur, ...p }));
    setError(null);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(inputOf(d, zone || thisZone()));
    } catch (e) {
      setError(errorText(e, tr));
      setBusy(false);
    }
  };
  const check = (what: AutomationStep["do"], on: boolean, change: (on: boolean) => void) => (
    <label className="flex min-h-[32px] items-center gap-2">
      <input type="checkbox" checked={on} onChange={(e) => change(e.target.checked)} />
      {stepName(what, tr)}
    </label>
  );
  return (
    <form
      data-testid="automation-form"
      className="space-y-3 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Input
        label={tr("alerts_name", undefined, "Name (optional)")}
        maxLength={80}
        value={d.name}
        onChange={(e) => set({ name: e.target.value })}
      />
      <div className="flex flex-wrap gap-3">
        <Select
          block={false}
          label="PS5"
          value={d.console}
          onChange={(e) => set({ console: e.target.value })}
          options={consoleOptions(profiles, d.console)}
        />
        <Input
          type="time"
          block={false}
          label={tr("auto_time", undefined, "Time")}
          hint={zone && zone !== thisZone() ? zone : undefined}
          value={d.time}
          onChange={(e) => set({ time: e.target.value })}
        />
      </div>
      {d.date && d.days.length === 0 ? (
        <Input
          type="date"
          block={false}
          label={tr("auto_date", undefined, "Only on this day")}
          hint={tr("auto_date_hint", undefined, "Clear it to pick days of the week instead.")}
          value={d.date}
          onChange={(e) => set({ date: e.target.value || undefined })}
        />
      ) : (
      <fieldset>
        <legend className="mb-1 text-xs font-medium">
          {tr("auto_days", undefined, "Days (none ticked: every day)")}
        </legend>
        <div className="flex flex-wrap gap-x-4">
          {weekdays(lang).map((name, i) => (
            <label key={i} className="flex min-h-[32px] items-center gap-1.5">
              <input
                type="checkbox"
                checked={d.days.includes(i)}
                onChange={(e) => set({ days: e.target.checked ? [...d.days, i] : d.days.filter((x) => x !== i) })}
              />
              {name}
            </label>
          ))}
        </div>
      </fieldset>
      )}
      <fieldset className="space-y-1">
        <legend className="mb-1 text-xs font-medium">{tr("auto_steps", undefined, "What to do, in this order")}</legend>
        {check("wake", d.wake, (wake) => set({ wake }))}
        {check("install_folder", d.install, (install) => set({ install }))}
        {d.install && (
          <div className="flex flex-wrap items-end gap-2 ps-6">
            <Input
              block={false}
              className="min-w-[16rem] flex-1"
              label={tr("auto_folder", undefined, "Folder on the computer PS5Upload runs on")}
              hint={tr(
                "auto_folder_hint",
                undefined,
                "Each package is installed once. One that is already on the PS5 is left alone.",
              )}
              value={d.folder}
              onChange={(e) => set({ folder: e.target.value })}
            />
            <BrowseButton mode="folder" onPick={(folder) => set({ folder })} />
          </div>
        )}
        {/* The engine's own queue, which AI agents and the API fill: shown only where one made that
            way already runs it. The app's queue is another one. */}
        {automation?.steps.some((s) => s.do === "run_queue") &&
          check("run_queue", d.queue, (queue) => set({ queue }))}
        {check("back_up_saves", d.backup, (backup) => set({ backup }))}
        {d.backup && (
          <p className="ps-6 text-xs text-[var(--color-muted)]">
            {tr("auto_backup_hint", undefined, "Backs up this PS5's changed saves into the folder set in Saves › Automatic backups. The automatic backups themselves can stay off.")}
          </p>
        )}
        {check("rest", d.rest, (rest) => set({ rest }))}
      </fieldset>
      {error && (
        <p role="alert" className="text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          {tr("save", undefined, "Save")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {tr("cancel", undefined, "Cancel")}
        </Button>
      </div>
    </form>
  );
}
