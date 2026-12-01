import { useState } from "react";

import { Button, Checkbox } from "../../components";
import type { SaveBackupSettings } from "../../api/saveBackup";
import { savesList } from "../../api/ps5";
import { consoleAddr, hostOf } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { backupHosts, newConsoles, perConsoleSupported } from "../../state/autoSaveBackup";
import { useRosterStore } from "../../state/roster";
import { useTr } from "../../state/lang";

/** What a console's first backup would copy, asked before it starts. */
export type FirstBackupSize =
  | { host: string; state: "counting" }
  | { host: string; state: "counted"; saves: number; bytes: number }
  | { host: string; state: "failed"; error: string };

/** The saves on `host` and their size: what its first backup copies. */
export async function countFirstBackup(host: string): Promise<FirstBackupSize> {
  try {
    const { saves } = await savesList(consoleAddr(host), 0);
    return {
      host,
      state: "counted",
      saves: saves.length,
      bytes: saves.reduce((n, s) => n + (s.size > 0 ? s.size : 0), 0),
    };
  } catch (e) {
    return { host, state: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

/** Before a console is turned on: how many saves its first backup copies and their size, with a
 *  way to start it or leave it. `enabled`: the automatic backups are on (the first backup starts
 *  at once); off, the console is only added. */
export function FirstBackupPrompt({
  sizing,
  name,
  enabled,
  onStart,
  onSkip,
}: {
  sizing: FirstBackupSize;
  name: string;
  enabled: boolean;
  onStart: () => void;
  onSkip: () => void;
}) {
  const tr = useTr();
  return (
    <div
      className="mt-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-2 text-xs"
      data-testid="auto-save-backup-first-size"
    >
      <p className="mb-2">
        {sizing.state === "counting"
          ? tr("saves_auto_first_counting", { name }, "Counting the saves on {name}…")
          : sizing.state === "counted"
            ? tr(
                "saves_auto_first_size",
                { name, n: sizing.saves, size: formatBytes(sizing.bytes) },
                "{name} has {n} saves ({size}). Its first backup copies them all to the backup folder.",
              )
            : tr(
                "saves_auto_first_unknown",
                { name, error: sizing.error },
                "Couldn't count the saves on {name} ({error}). Its first backup copies them all to the backup folder.",
              )}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" disabled={sizing.state === "counting"} onClick={onStart}>
          {enabled
            ? tr("saves_auto_first_start", undefined, "Start backup")
            : tr("saves_auto_new_console_add", undefined, "Add")}
        </Button>
        <Button variant="ghost" size="sm" onClick={onSkip}>
          {tr("saves_auto_first_skip", undefined, "Not now")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Which consoles the automatic backups copy (#1047). A console added to the app is left out until
 * the person turns it on: a line asks about each new one, and turning one on first says how many
 * saves its first backup copies and how big they are, with a way to start it or not. The consoles
 * the engine backed up before stay on.
 */
export function AutoBackupConsoles({
  settings,
  onChoose,
}: {
  settings: SaveBackupSettings;
  onChoose: (host: string, on: boolean) => void;
}) {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const [sizing, setSizing] = useState<FirstBackupSize | null>(null);
  const consoles = backupHosts(profiles);
  if (consoles.length === 0) return null;
  const name = (h: string) => profiles.find((p) => hostOf(p.host) === h)?.name || h;
  const fresh = settings.enabled ? newConsoles(consoles, settings) : [];

  const askToAdd = (host: string) => {
    setSizing({ host, state: "counting" });
    void countFirstBackup(host).then((r) => setSizing((now) => (now?.host === host ? r : now)));
  };

  return (
    <div className="mt-3 border-t border-[var(--color-border)] pt-3 text-sm" data-testid="auto-save-backup-consoles">
      {fresh.map((h) => (
        <div key={h} className="mb-2 flex flex-wrap items-center gap-2 text-xs" data-testid="auto-save-backup-new-console">
          <span className="min-w-0 flex-1 basis-[12rem]">
            {tr("saves_auto_new_console", { name: name(h) }, "New console {name} isn't in automatic backups. Add it?")}
          </span>
          <Button variant="secondary" size="sm" onClick={() => askToAdd(h)} disabled={sizing?.host === h}>
            {tr("saves_auto_new_console_add", undefined, "Add")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onChoose(h, false)}>
            {tr("saves_auto_new_console_no", undefined, "No")}
          </Button>
        </div>
      ))}
      <fieldset>
        <legend className="mb-1 text-xs text-[var(--color-muted)]">
          {tr("saves_auto_consoles", undefined, "Consoles to back up")}
        </legend>
        {consoles.map((h) => (
          <Checkbox
            key={h}
            label={name(h)}
            checked={settings.hosts.includes(h)}
            onChange={(on) => (on ? askToAdd(h) : onChoose(h, false))}
          />
        ))}
      </fieldset>
      {perConsoleSupported(settings) && (
        <p className="mt-1 text-xs text-[var(--color-muted)]">
          {tr(
            "saves_auto_consoles_note",
            undefined,
            "A console you add to PS5Upload is backed up only once you turn it on here.",
          )}
        </p>
      )}
      {sizing && (
        <FirstBackupPrompt
          sizing={sizing}
          name={name(sizing.host)}
          enabled={settings.enabled}
          onStart={() => {
            onChoose(sizing.host, true);
            setSizing(null);
          }}
          onSkip={() => setSizing(null)}
        />
      )}
    </div>
  );
}
