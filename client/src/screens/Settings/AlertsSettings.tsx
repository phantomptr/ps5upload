// Settings › Notifications › Alerts on your phone (engine alerts.rs): a message away from this
// screen when an install finishes, an upload fails or a PS5 runs hot. The engine sends them, so
// they come with the app closed too, as long as the engine runs.

import { useEffect, useState } from "react";

import {
  addAlert,
  ALERT_EVENTS,
  ALERT_KINDS,
  AlertError,
  changeAlert,
  hhmmOf,
  listAlerts,
  minutesOf,
  removeAlert,
  testAlert,
  type AlertEvent,
  type AlertInput,
  type AlertKind,
  type AlertTarget,
} from "../../api/alerts";
import { thisZone } from "../../api/automations";
import { Button, Input, Select, Toggle } from "../../components";
import { humanizeCaught } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

const SERVICE: Record<Exclude<AlertKind, "webhook">, string> = {
  ntfy: "ntfy",
  discord: "Discord",
  telegram: "Telegram",
};

function kindName(kind: AlertKind, tr: Tr): string {
  return kind === "webhook" ? tr("alerts_kind_webhook", undefined, "Another service (webhook)") : SERVICE[kind];
}

function eventName(e: AlertEvent, tr: Tr): string {
  switch (e) {
    case "install_done":
      return tr("alerts_ev_install_done", undefined, "An install finishes");
    case "install_failed":
      return tr("alerts_ev_install_failed", undefined, "An install fails");
    case "transfer_done":
      return tr("alerts_ev_transfer_done", undefined, "An upload or download finishes");
    case "transfer_failed":
      return tr("alerts_ev_transfer_failed", undefined, "An upload or download fails");
    case "backup_done":
      return tr("alerts_ev_backup_done", undefined, "Saves are backed up");
    case "backup_failed":
      return tr("alerts_ev_backup_failed", undefined, "A save backup fails");
    case "too_hot":
      return tr("alerts_ev_too_hot", undefined, "A PS5 runs hot");
    case "automation_done":
      return tr("alerts_ev_automation_done", undefined, "An automation finishes");
    case "automation_failed":
      return tr("alerts_ev_automation_failed", undefined, "An automation stops");
    case "friend_asks":
      return tr("alerts_ev_friend_asks", undefined, "A friend asks to join your game");
  }
}

/** The messages in the app's language. {name} is the game or file, {ps5} the console, {why} what
 *  went wrong: the engine fills them in, so they stay as they are. */
export function alertTexts(tr: Tr): Record<string, string> {
  const v = { name: "{name}", ps5: "{ps5}", why: "{why}" };
  return {
    install_done: tr("alerts_msg_install_done", v, "{name} is installed on {ps5}."),
    install_failed: tr("alerts_msg_install_failed", v, "{name} was not installed on {ps5}. {why}"),
    transfer_done: tr("alerts_msg_transfer_done", v, "{name} is finished."),
    transfer_failed: tr("alerts_msg_transfer_failed", v, "{name} did not finish. {why}"),
    backup_done: tr("alerts_msg_backup_done", v, "Saves are backed up ({why})."),
    backup_failed: tr("alerts_msg_backup_failed", v, "Some saves are not backed up. {why}"),
    too_hot: tr("alerts_msg_too_hot", v, "{ps5} is running hot ({why}). Check that its vents are free."),
    automation_done: tr("alerts_msg_automation_done", v, "{name} is done on {ps5}. {why}"),
    automation_failed: tr("alerts_msg_automation_failed", v, "{name} stopped on {ps5}. {why}"),
    friend_asks: tr("alerts_msg_friend_asks", v, "{name} asks to join your game on {ps5}."),
    test: tr("alerts_msg_test", undefined, "Alerts from PS5Upload arrive here."),
  };
}

/** What stands in the way, in the app's language where the engine named it. */
export function alertErrorText(e: unknown, tr: Tr): string {
  switch (e instanceof AlertError ? e.code : "") {
    case "url":
      return tr("alerts_err_url", undefined, "Enter the full address, starting with https://.");
    case "ntfy":
      return tr("alerts_err_ntfy", undefined, "The address needs your topic at the end, like https://ntfy.sh/my-topic.");
    case "discord":
      return tr("alerts_err_discord", undefined, "That is not a Discord webhook address.");
    case "token":
      return tr("alerts_err_token", undefined, "That is not a Telegram bot token.");
    case "chat":
      return tr("alerts_err_chat", undefined, "Enter your chat ID.");
    case "not_sent":
      return tr(
        "alerts_err_not_sent",
        { why: (e as Error).message },
        `The message did not go out: ${(e as Error).message}`,
      );
    default:
      return humanizeCaught(e);
  }
}

const DEFAULT_EVENTS: AlertEvent[] = [
  "install_done",
  "install_failed",
  "transfer_failed",
  "backup_failed",
  "too_hot",
  "automation_failed",
];

interface Draft {
  kind: AlertKind;
  name: string;
  events: AlertEvent[];
  url: string;
  token: string;
  chat: string;
  quiet: boolean;
  from: string;
  to: string;
}

export function draftOf(t: AlertTarget | null): Draft {
  return {
    kind: t?.kind ?? "ntfy",
    name: t?.name ?? "",
    events: t?.events ?? DEFAULT_EVENTS,
    url: "",
    token: "",
    chat: "",
    quiet: !!t?.quiet,
    from: hhmmOf(t?.quiet?.from_min ?? 22 * 60),
    to: hhmmOf(t?.quiet?.to_min ?? 8 * 60),
  };
}

/** What is sent for a draft. A secret left empty while editing is left out, so the engine keeps
 *  the one it has. */
export function inputOf(d: Draft, editing: boolean, texts: Record<string, string>): AlertInput {
  const from = minutesOf(d.from);
  const to = minutesOf(d.to);
  const secret = (v: string) => (editing && !v.trim() ? undefined : v.trim());
  return {
    ...(editing ? {} : { kind: d.kind }),
    name: d.name.trim(),
    events: d.events,
    texts,
    quiet:
      d.quiet && from !== null && to !== null && from !== to
        ? { from_min: from, to_min: to, utc_offset_min: -new Date().getTimezoneOffset(), zone: thisZone() }
        : null,
    ...(d.kind === "telegram"
      ? { token: secret(d.token), chat: secret(d.chat) }
      : { url: secret(d.url), ...(d.kind === "discord" ? {} : { token: secret(d.token) }) }),
  };
}

export function AlertsSettings() {
  const tr = useTr();
  const [targets, setTargets] = useState<AlertTarget[] | null>(null);
  const [editing, setEditing] = useState<AlertTarget | "new" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<{ id: string; text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    listAlerts().then(
      (t) => !gone && setTargets(t),
      (e) => !gone && setError(humanizeCaught(e)),
    );
    return () => {
      gone = true;
    };
  }, []);

  const run = async (id: string, work: () => Promise<void>) => {
    setBusy(id);
    setNote(null);
    try {
      await work();
    } catch (e) {
      setNote({ id, text: alertErrorText(e, tr), ok: false });
    } finally {
      setBusy(null);
    }
  };
  const reload = async () => setTargets(await listAlerts());

  return (
    <div className="space-y-3 text-sm" data-testid="alerts-settings">
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "alerts_intro",
          undefined,
          "Get a message when an install finishes, an upload fails or a PS5 runs hot, even when you're not at this screen. PS5Upload has to be running here (or on the NAS that runs it). Messages never contain addresses or file paths.",
        )}
      </p>
      {error && (
        <p role="alert" className="text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
      {targets?.map((t) =>
        editing !== "new" && editing?.id === t.id ? (
          <AlertForm
            key={t.id}
            target={t}
            onCancel={() => setEditing(null)}
            onSave={async (input) => {
              await changeAlert(t.id, input);
              await reload();
              setEditing(null);
            }}
          />
        ) : (
          <div
            key={t.id}
            data-testid="alert-target"
            className="space-y-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3"
          >
            <Toggle
              checked={t.enabled}
              disabled={busy === t.id}
              onChange={(on) =>
                void run(t.id, async () => {
                  await changeAlert(t.id, { enabled: on });
                  await reload();
                })
              }
              label={t.name || kindName(t.kind, tr)}
              hint={`${kindName(t.kind, tr)} · ${t.events.map((e) => eventName(e, tr)).join(", ")}`}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={busy === t.id}
                onClick={() =>
                  void run(t.id, async () => {
                    await testAlert(t.id);
                    setNote({ id: t.id, text: tr("alerts_test_ok", undefined, "Sent. Look at your phone."), ok: true });
                  })
                }
              >
                {tr("alerts_test", undefined, "Send a test")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(t)}>
                {tr("alerts_edit", undefined, "Change")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy === t.id}
                onClick={() =>
                  void run(t.id, async () => {
                    await removeAlert(t.id);
                    await reload();
                  })
                }
              >
                {tr("remove", undefined, "Remove")}
              </Button>
            </div>
            {note?.id === t.id && (
              <p
                role="status"
                className={`text-xs ${note.ok ? "text-[var(--color-good)]" : "text-[var(--color-bad)]"}`}
              >
                {note.text}
              </p>
            )}
          </div>
        ),
      )}
      {editing === "new" ? (
        <AlertForm
          target={null}
          onCancel={() => setEditing(null)}
          onSave={async (input) => {
            await addAlert(input);
            await reload();
            setEditing(null);
          }}
        />
      ) : (
        targets && (
          <Button size="sm" variant="primary" onClick={() => setEditing("new")}>
            {tr("alerts_add", undefined, "Add alerts")}
          </Button>
        )
      )}
    </div>
  );
}

function AlertForm({
  target,
  onSave,
  onCancel,
}: {
  target: AlertTarget | null;
  onSave: (input: AlertInput) => Promise<void>;
  onCancel: () => void;
}) {
  const tr = useTr();
  const [d, setD] = useState<Draft>(() => draftOf(target));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<Draft>) => {
    setD((cur) => ({ ...cur, ...p }));
    setError(null);
  };
  const kept = target ? tr("alerts_kept", undefined, "Saved. Leave it empty to keep it.") : undefined;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(inputOf(d, !!target, alertTexts(tr)));
    } catch (e) {
      setError(alertErrorText(e, tr));
      setBusy(false);
    }
  };
  const help: Record<AlertKind, string> = {
    ntfy: tr(
      "alerts_help_ntfy",
      undefined,
      "Install the free ntfy app on your phone and subscribe to a topic. Pick a name nobody can guess: anyone who knows it can read your alerts.",
    ),
    discord: tr(
      "alerts_help_discord",
      undefined,
      "In Discord, open Edit Channel › Integrations › Webhooks, make a new webhook and copy its address.",
    ),
    telegram: tr(
      "alerts_help_telegram",
      undefined,
      "In Telegram, make a bot with @BotFather and send your bot any message. Then enter its token and your chat ID.",
    ),
    webhook: tr("alerts_help_webhook", undefined, "PS5Upload sends a small JSON message to this address each time."),
  };
  return (
    <form
      data-testid="alert-form"
      className="space-y-3 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {!target && (
        <Select
          label={tr("alerts_where", undefined, "Send to")}
          value={d.kind}
          onChange={(e) => set({ kind: e.target.value as AlertKind })}
          options={ALERT_KINDS.map((k) => ({ value: k, label: kindName(k, tr) }))}
        />
      )}
      <p className="text-xs text-[var(--color-muted)]">{help[d.kind]}</p>
      {d.kind === "telegram" ? (
        <>
          <Input
            type="password"
            autoComplete="off"
            label={tr("alerts_bot_token", undefined, "Bot token")}
            hint={kept}
            value={d.token}
            onChange={(e) => set({ token: e.target.value })}
          />
          <Input
            autoComplete="off"
            label={tr("alerts_chat", undefined, "Chat ID")}
            hint={kept}
            value={d.chat}
            onChange={(e) => set({ chat: e.target.value })}
          />
        </>
      ) : (
        <>
          <Input
            type="url"
            autoComplete="off"
            spellCheck={false}
            label={
              d.kind === "ntfy"
                ? tr("alerts_topic", undefined, "Topic address")
                : tr("alerts_address", undefined, "Webhook address")
            }
            placeholder={d.kind === "ntfy" ? "https://ntfy.sh/my-topic" : "https://"}
            hint={kept}
            value={d.url}
            onChange={(e) => set({ url: e.target.value })}
          />
          {d.kind !== "discord" && (
            <Input
              type="password"
              autoComplete="off"
              label={tr("alerts_access_token", undefined, "Access token (only if yours needs one)")}
              hint={kept}
              value={d.token}
              onChange={(e) => set({ token: e.target.value })}
            />
          )}
        </>
      )}
      <Input
        label={tr("alerts_name", undefined, "Name (optional)")}
        maxLength={60}
        value={d.name}
        onChange={(e) => set({ name: e.target.value })}
      />
      <fieldset className="space-y-1">
        <legend className="mb-1 text-xs font-medium">{tr("alerts_tell_me", undefined, "Tell me when")}</legend>
        {ALERT_EVENTS.map((ev) => (
          <label key={ev} className="flex min-h-[32px] items-center gap-2">
            <input
              type="checkbox"
              checked={d.events.includes(ev)}
              onChange={(e) =>
                set({ events: e.target.checked ? [...d.events, ev] : d.events.filter((x) => x !== ev) })
              }
            />
            {eventName(ev, tr)}
          </label>
        ))}
      </fieldset>
      <Toggle
        checked={d.quiet}
        onChange={(quiet) => set({ quiet })}
        label={tr("alerts_quiet", undefined, "Quiet hours")}
        hint={tr("alerts_quiet_hint", undefined, "Only a hot PS5 is still reported between these times.")}
      />
      {d.quiet && (
        <div className="flex flex-wrap gap-2">
          <Input
            type="time"
            block={false}
            label={tr("alerts_quiet_from", undefined, "From")}
            value={d.from}
            onChange={(e) => set({ from: e.target.value })}
          />
          <Input
            type="time"
            block={false}
            label={tr("alerts_quiet_to", undefined, "To")}
            value={d.to}
            onChange={(e) => set({ to: e.target.value })}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={busy || d.events.length === 0}>
          {tr("save", undefined, "Save")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {tr("cancel", undefined, "Cancel")}
        </Button>
      </div>
    </form>
  );
}
