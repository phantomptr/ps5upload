// Settings › Automations › Home Assistant (engine home_assistant.rs): the address of the person's
// MQTT broker, and whether Home Assistant may wake and rest a PS5. The PS5s then appear there.

import { useCallback, useEffect, useState } from "react";

import {
  homeAssistant,
  setHomeAssistant,
  type HomeAssistantPatch,
  type HomeAssistantView,
  type HomeAssistantWords,
} from "../../api/homeAssistant";
import { Button, Input, Toggle } from "../../components";
import { humanizeCaught } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";

type Tr = ReturnType<typeof useTr>;

/** The section's title: a product's name, the same in every language. */
export const HOME_ASSISTANT = "Home Assistant";

interface Draft {
  host: string;
  port: string;
  user: string;
  /** Empty: the one kept stays. */
  password: string;
}

const draftOf = (v: HomeAssistantView): Draft => ({
  host: v.host,
  port: String(v.port),
  user: v.user,
  password: "",
});

export function haWords(tr: Tr): HomeAssistantWords {
  return {
    state: tr("ha_word_state", undefined, "State"),
    game: tr("ha_word_game", undefined, "Game"),
    cpu: tr("ha_word_cpu", undefined, "CPU temperature"),
    soc: tr("ha_word_soc", undefined, "SoC temperature"),
    wake: tr("ha_word_wake", undefined, "Wake"),
    rest: tr("power_action_standby", undefined, "Rest mode"),
  };
}

/** What Connect sends. The password only when one was typed, or when there is no user any more
 *  (a broker takes no password without one). */
export function haPatch(d: Draft, had: HomeAssistantView, words: HomeAssistantWords): HomeAssistantPatch {
  const user = d.user.trim();
  return {
    enabled: true,
    host: d.host.trim(),
    port: Number(d.port) || 0,
    user,
    words,
    ...(d.password ? { password: d.password } : !user && had.has_password ? { password: "" } : {}),
  };
}

/** How long after a change the state is asked again: the connection takes a moment. */
const POLL_MS = 3000;

export function HomeAssistantSettings() {
  const tr = useTr();
  const [view, setView] = useState<HomeAssistantView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Why the state could not be read; gone with the next read that works. */
  const [unread, setUnread] = useState<string | null>(null);

  const read = useCallback(async () => {
    try {
      const v = await homeAssistant();
      setView(v);
      setDraft((d) => d ?? draftOf(v));
      setUnread(null);
    } catch (e) {
      setUnread(humanizeCaught(e));
    }
  }, []);
  useEffect(() => {
    void read();
  }, [read]);
  const on = view?.enabled ?? false;
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(t);
  }, [on, read]);

  const send = async (patch: HomeAssistantPatch) => {
    setBusy(true);
    setError(null);
    try {
      const v = await setHomeAssistant(patch);
      setView(v);
      setDraft(draftOf(v));
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setBusy(false);
    }
  };

  const problem = error ?? unread;
  if (!view || !draft) return problem ? <p className="text-sm text-[var(--color-bad)]">{problem}</p> : null;
  const edit = (p: Partial<Draft>) => setDraft({ ...draft, ...p });
  const changed =
    draft.host.trim() !== view.host ||
    draft.port !== String(view.port) ||
    draft.user.trim() !== view.user ||
    draft.password !== "";
  return (
    <div className="space-y-3" data-testid="ha-settings">
      <p className="text-sm text-[var(--color-muted)]">
        {tr(
          "ha_hint_v1",
          undefined,
          "Shows your PS5s in Home Assistant: on, resting or off, the game that runs and the temperatures. It needs an MQTT broker (Home Assistant's Mosquitto app is one) and the MQTT integration. The PS5s then appear by themselves while PS5Upload runs.",
        )}
      </p>
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(haPatch(draft, view, haWords(tr)));
        }}
      >
        <Input
          label={tr("ha_host", undefined, "MQTT broker's address")}
          placeholder="192.168.1.20"
          value={draft.host}
          onChange={(e) => edit({ host: e.target.value })}
          autoCapitalize="none"
          spellCheck={false}
          data-testid="ha-host"
        />
        <Input
          label={tr("conn_port", undefined, "Port")}
          inputMode="numeric"
          value={draft.port}
          onChange={(e) => edit({ port: e.target.value.replace(/\D/g, "").slice(0, 5) })}
        />
        <Input
          label={tr("conn_user", undefined, "User")}
          value={draft.user}
          onChange={(e) => edit({ user: e.target.value })}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <Input
          label={tr("conn_password", undefined, "Password")}
          type="password"
          value={draft.password}
          placeholder={view.has_password ? tr("conn_password_kept", undefined, "Saved — leave empty to keep it") : ""}
          onChange={(e) => edit({ password: e.target.value })}
          autoComplete="new-password"
        />
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          {(!on || changed) && (
            <Button type="submit" loading={busy} disabled={!draft.host.trim()} data-testid="ha-connect">
              {on ? tr("save", undefined, "Save") : tr("ha_connect", undefined, "Connect")}
            </Button>
          )}
          {on && (
            <Button variant="secondary" disabled={busy} onClick={() => void send({ enabled: false })}>
              {tr("ha_turn_off", undefined, "Turn off")}
            </Button>
          )}
        </div>
      </form>
      {on && (
        <p className="text-sm" role="status" data-testid="ha-status">
          {view.connected
            ? view.consoles.length > 0
              ? tr("ha_connected", { names: view.consoles.join(", ") }, "Connected. In Home Assistant: {names}")
              : tr("ha_connected_none", undefined, "Connected. Looking for your PS5s…")
            : view.error
              ? `${tr("ha_not_connected", undefined, "Not connected, trying again")}: ${view.error}`
              : tr("ha_connecting", undefined, "Connecting…")}
        </p>
      )}
      <Toggle
        checked={view.control}
        disabled={busy}
        onChange={(control) => void send({ control, words: haWords(tr) })}
        label={tr("ha_control", undefined, "Let Home Assistant wake a PS5 and put it in rest mode")}
        hint={tr(
          "ha_control_hint",
          undefined,
          "Adds two buttons there. A PS5 with a game open, friends playing or something installing is never put in rest mode. Waking needs Remote Play set up with that PS5 here.",
        )}
      />
      {problem && (
        <p className="text-sm text-[var(--color-bad)]" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
