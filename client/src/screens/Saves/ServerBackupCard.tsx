import { useEffect, useRef, useState } from "react";
import { FolderOpen, Play, Server } from "lucide-react";

import { Button, Checkbox, Select } from "../../components";
import type { ServerBackupMode } from "../../api/saveBackup";
import { pickPath } from "../../lib/pickPath";
import { displayPath, parseRemotePath } from "../../lib/remotePath";
import { formatDate } from "../../lib/formatDate";
import { formatBytes } from "../../lib/format";
import { hostOf } from "../../lib/addr";
import { takesFiles } from "../../lib/places";
import { useConnectionsStore } from "../../state/connections";
import { useRosterStore } from "../../state/roster";
import { clampKeep, numberBoxLeft } from "../../state/autoSaveBackup";
import {
  clampHours,
  driveKeep,
  isChosen,
  serverCloseNoticeSupported,
  serverConsoleCopySupported,
  serverIntervalChoices,
  serverIntervalMinutes,
  serverMinutesSupported,
  toggleChosen,
  toggleUserChoice,
  userChosen,
  useServerBackupStore,
} from "../../state/serverSaveBackup";
import { useTr } from "../../state/lang";
import { userHex } from "./saveUsers";
import { ConsoleCopyChoice, intervalLabel, useConsoleDrives } from "./AutoBackupCard";
import { BackupLayoutChoice, layoutSupported } from "./BackupLayoutChoice";
import { BackupProgressModal, BackupRunBar, useBackupRuns } from "./BackupProgress";
import { FolderBackupChoice, foldersSupported } from "./FolderBackupChoice";
import { shareCheckedNothingNew } from "./backupStatus";

/** Backups to a network share (#592): where, when (on a schedule, from 10 minutes to a day, or after a game is closed),
 *  which consoles and users, and how the last one went. The engine runs them and verifies each
 *  copy by reading it back from the server; restores are on each game's page. */
export default function ServerBackupCard({
  owners,
}: {
  /** The users with saves on the console shown (named where the console names them). */
  owners: Array<{ id: number; name: string | null }>;
}) {
  const tr = useTr();
  const { settings, status, nextAt, error, saving, refresh, set, runNow } = useServerBackupStore();
  const connections = useConnectionsStore((s) => s.connections);
  const loadConnections = useConnectionsStore((s) => s.load);
  const profiles = useRosterStore((s) => s.profiles);
  const [server, setServer] = useState("");
  const [progressOpen, setProgressOpen] = useState(false);
  const copySupported = serverConsoleCopySupported(settings) && !!settings?.target;
  const consoleDrives = useConsoleDrives(copySupported);

  useEffect(() => {
    void refresh();
    void loadConnections().catch(() => {});
  }, [refresh, loadConnections]);
  const running = status?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(id);
  }, [running, refresh]);
  // The last run's record (#895): asked again whenever a run starts or ends.
  const runs = useBackupRuns("share", false, `${running}-${status?.last_at ?? 0}`);
  const targetConn = settings?.target ? parseRemotePath(settings.target)?.connectionId : undefined;
  // The saved folder's server is shown when it is loaded or changes. Not on every change of
  // `server`: that put the list back on it the moment another server was picked, so the folder
  // could never be moved to a different server.
  const shownTarget = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Not again when the screen is shown again: the server picked since stays picked.
    if (!targetConn || shownTarget.current === targetConn) return;
    shownTarget.current = targetConn;
    setServer(targetConn);
  }, [targetConn]);
  useEffect(() => {
    if (!targetConn && !server && connections.length > 0) setServer(connections[0].id);
  }, [targetConn, connections, server]);

  if (!settings) return null;
  const target = settings.target;
  const nameOf = (id: string) => connections.find((c) => c.id === id)?.name;
  const consoles = [...new Set(profiles.map((p) => hostOf(p.host)).filter(Boolean))].sort();
  const consoleName = (h: string) => profiles.find((p) => hostOf(p.host) === h)?.name || h;
  const userIds = owners.map((o) => o.id >>> 0);

  async function chooseFolder() {
    if (!server) return;
    const picked = await pickPath({
      mode: "folder",
      source: { connectionId: server },
      title: tr("saves_server_pick", undefined, "Folder for save backups on the server"),
    });
    if (picked) await set({ target: picked });
  }

  const modeLabel = (m: ServerBackupMode) =>
    m === "interval"
      ? serverMinutesSupported(settings)
        ? tr("saves_server_mode_schedule", undefined, "On a schedule")
        : tr("saves_server_mode_interval", undefined, "Every few hours")
      : m === "after_close"
        ? tr("saves_server_mode_closed", undefined, "After a game is closed")
        : tr("saves_server_mode_off", undefined, "Off");
  const trigger =
    status?.last_trigger === "closed"
      ? tr("saves_server_trigger_closed", undefined, "a game was closed")
      : status?.last_trigger === "manual"
        ? tr("saves_server_trigger_manual", undefined, "Back up now")
        : tr("saves_server_trigger_interval", undefined, "on schedule");

  return (
    <section
      className="mb-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] p-4"
      data-testid="server-save-backup"
    >
      <header className="mb-1 flex flex-wrap items-center gap-2">
        <Server size={14} />
        <h3 className="flex-1 basis-[8rem] text-sm font-semibold">
          {tr("saves_server_title", undefined, "Backups to a network share")}
        </h3>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<Play size={12} />}
          onClick={() => void runNow()}
          disabled={!target || running}
        >
          {tr("saves_auto_run_now", undefined, "Back up now")}
        </Button>
      </header>
      <p className="mb-3 text-xs text-[var(--color-muted)]">
        {tr(
          "saves_server_note",
          undefined,
          "The engine copies saves that changed to a folder on a saved server (SMB, or any server under Connections), reads each copy back to check it is complete, and keeps a few versions. Restore one from the game's page.",
        )}
      </p>
      {connections.length === 0 ? (
        <p className="text-xs text-[var(--color-muted)]">
          {tr("saves_server_no_servers", undefined, "Add a server under Connections first.")}
        </p>
      ) : (
        <div className="grid gap-2 text-sm sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <div className="min-w-0">
            <Select
              label={tr("saves_server_server", undefined, "Server")}
              value={server}
              onChange={(e) => setServer(e.target.value)}
              options={connections.filter(takesFiles).map((c) => ({ value: c.id, label: c.name }))}
            />
            <div className="mt-1 break-all font-mono text-xs">
              {target
                ? displayPath(target, nameOf)
                : tr("saves_server_no_folder", undefined, "Choose a folder on the server to turn this on.")}
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<FolderOpen size={12} />}
            onClick={() => void chooseFolder()}
            loading={saving}
            disabled={!server}
          >
            {tr("saves_auto_folder", undefined, "Choose folder")}
          </Button>
        </div>
      )}
      {target && (
        <>
          <div className="mt-3 grid gap-2 border-t border-[var(--color-border)] pt-3 text-sm sm:grid-cols-3">
            <Select
              label={tr("saves_server_when", undefined, "When")}
              value={settings.mode}
              onChange={(e) => void set({ mode: e.target.value as ServerBackupMode })}
              options={(["off", "interval", "after_close"] as const).map((m) => ({ value: m, label: modeLabel(m) }))}
            />
            {settings.mode === "interval" && serverMinutesSupported(settings) && (
              <Select
                label={tr("saves_auto_every", undefined, "Back up every")}
                data-testid="server-backup-every"
                value={String(serverIntervalMinutes(settings))}
                onChange={(e) => {
                  const every_minutes = Number(e.target.value);
                  if (every_minutes !== serverIntervalMinutes(settings)) void set({ every_minutes });
                }}
                options={serverIntervalChoices(serverIntervalMinutes(settings)).map((m) => ({
                  value: String(m),
                  label: intervalLabel(m, tr),
                }))}
              />
            )}
            {settings.mode === "interval" && !serverMinutesSupported(settings) && (
              <label className="text-xs text-[var(--color-muted)]">
                {tr("saves_server_hours", undefined, "Every (hours)")}
                <input
                  type="number"
                  min={1}
                  max={168}
                  defaultValue={settings.every_hours}
                  key={settings.every_hours}
                  onBlur={(e) => {
                    const left = numberBoxLeft(e.target.value, settings.every_hours, clampHours);
                    e.target.value = left.show;
                    if (left.save !== null) void set({ every_hours: left.save });
                  }}
                  className="mt-1 block w-24 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-2 py-1 text-sm text-[var(--color-text)]"
                />
              </label>
            )}
            <label className="text-xs text-[var(--color-muted)]">
              {tr("saves_auto_keep", undefined, "Versions to keep")}
              <input
                type="number"
                min={1}
                max={50}
                defaultValue={settings.keep}
                key={settings.keep}
                onBlur={(e) => {
                  const left = numberBoxLeft(e.target.value, settings.keep, clampKeep);
                  e.target.value = left.show;
                  if (left.save !== null) void set({ keep: left.save });
                }}
                className="mt-1 block w-24 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-2 py-1 text-sm text-[var(--color-text)]"
              />
            </label>
          </div>
          {settings.mode === "after_close" && serverCloseNoticeSupported(settings) && (
            <div className="mt-3 border-t border-[var(--color-border)] pt-3" data-testid="server-save-backup-notice">
              <Checkbox
                label={tr(
                  "saves_server_close_notice",
                  undefined,
                  "Show a notice on the PS5 when a backup check finishes",
                )}
                checked={!!settings.close_notice}
                onChange={(on) => void set({ close_notice: on })}
              />
            </div>
          )}
          {(consoles.length > 1 || userIds.length > 1) && (
            <div className="mt-3 grid gap-3 border-t border-[var(--color-border)] pt-3 sm:grid-cols-2">
              {consoles.length > 1 && (
                <fieldset>
                  <legend className="mb-1 text-xs text-[var(--color-muted)]">
                    {tr("saves_server_consoles", undefined, "Consoles")}
                  </legend>
                  {consoles.map((h) => (
                    <Checkbox
                      key={h}
                      label={consoleName(h)}
                      checked={isChosen(settings.hosts, h)}
                      onChange={(on) => void set({ hosts: toggleChosen(settings.hosts, h, on, consoles) })}
                    />
                  ))}
                </fieldset>
              )}
              {userIds.length > 1 && (
                <fieldset>
                  <legend className="mb-1 text-xs text-[var(--color-muted)]">
                    {tr("saves_server_users", undefined, "Users")}
                  </legend>
                  {owners.map((o) => (
                    <Checkbox
                      key={o.id}
                      label={o.name ?? tr("saves_user_other", { id: userHex(o.id) }, "Other user ({id})")}
                      checked={userChosen(settings, o.id >>> 0)}
                      onChange={(on) => void set(toggleUserChoice(settings, o.id >>> 0, on, userIds))}
                    />
                  ))}
                </fieldset>
              )}
            </div>
          )}
          {layoutSupported(settings) && (
            <BackupLayoutChoice
              testId="server-save-backup-layout"
              settings={settings}
              status={status?.decrypted}
              onChange={(patch) => void set(patch)}
            />
          )}
          {foldersSupported(settings) && (
            <FolderBackupChoice
              testId="server-save-backup-folders"
              folders={settings.folders ?? []}
              onChange={(folders) => void set({ folders })}
              from="share"
              driveCopies={!!settings.console_drive}
            />
          )}
          {copySupported && (
            <ConsoleCopyChoice
              testId="server-save-backup-console"
              drive={settings.console_drive ?? ""}
              drives={consoleDrives.drives}
              connected={consoleDrives.connected}
              loadError={consoleDrives.error}
              status={status?.console_copy}
              onChange={(console_drive) => {
                if (console_drive !== settings.console_drive) void set({ console_drive });
              }}
            >
              <label htmlFor="server-save-backup-console-keep" className="text-xs text-[var(--color-muted)]">
                {tr("saves_server_console_keep", undefined, "Versions to keep on the PS5 drive")}
              </label>
              <input
                id="server-save-backup-console-keep"
                data-testid="server-save-backup-console-keep"
                type="number"
                min={1}
                max={50}
                defaultValue={driveKeep(settings)}
                key={driveKeep(settings)}
                onBlur={(e) => {
                  const left = numberBoxLeft(e.target.value, driveKeep(settings), clampKeep);
                  e.target.value = left.show;
                  if (left.save !== null) void set({ console_keep: left.save });
                }}
                className="w-20 justify-self-start rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-2 py-1 text-sm text-[var(--color-text)] sm:justify-self-end"
              />
              <p className="text-xs text-[var(--color-muted)] sm:col-span-2">
                {tr(
                  "saves_server_console_note",
                  undefined,
                  "If the server can't be reached, the PS5 drive still gets its copy, and the server is tried again next time.",
                )}
              </p>
            </ConsoleCopyChoice>
          )}
        </>
      )}
      {error && <p className="mt-2 text-xs text-[var(--color-bad)]">{error}</p>}
      {target && (
        <div className="mt-2 space-y-0.5 text-xs text-[var(--color-muted)]" data-testid="server-save-backup-status">
          {running ? (
            <p>{tr("saves_auto_running", undefined, "Backing up now…")}</p>
          ) : status && status.last_at > 0 ? (
            <p>
              {tr(
                "saves_server_last",
                {
                  when: formatDate(new Date(status.last_at)),
                  why: trigger,
                  ok: status.verified,
                  failed: status.failed,
                },
                "Last backup ({when}, {why}): {ok} verified, {failed} failed.",
              )}
              {status.last_error ? ` ${status.last_error}` : ""}
            </p>
          ) : (
            <p>{tr("saves_server_none_yet", undefined, "No backup yet.")}</p>
          )}
          {!running && shareCheckedNothingNew(status) !== null && (
            <p data-testid="server-save-backup-last-check">
              {/* Nothing backed up yet: "no new changes" read as if the saves had been looked at. */}
              {settings.mode === "after_close" && !status?.last_at
                ? tr(
                    "saves_last_check_waits",
                    {
                      when: formatDate(new Date(shareCheckedNothingNew(status)!)),
                      button: tr("saves_auto_run_now", undefined, "Back up now"),
                    },
                    "Last check: {when}. A game's save is backed up after you close the game on the PS5. To back up every save now, press “{button}”.",
                  )
                : tr(
                    "saves_last_check_none",
                    { when: formatDate(new Date(shareCheckedNothingNew(status)!)) },
                    "Last check: {when}, no new changes.",
                  )}
            </p>
          )}
          {!running && status?.last_verified && (
            <p className="break-all" title={status.last_verified.sha256}>
              {tr(
                "saves_server_verified",
                {
                  file: status.last_verified.file,
                  size: formatBytes(status.last_verified.size),
                  n: status.last_verified.entries,
                  sha: status.last_verified.sha256.slice(0, 12),
                },
                "Newest verified: {file} ({size}, {n} files, SHA-256 {sha}…)",
              )}
            </p>
          )}
          {settings.mode === "interval" && nextAt !== null && nextAt > 0 && (
            <p>{tr("saves_server_next", { when: formatDate(new Date(nextAt)) }, "Next: {when}")}</p>
          )}
          <BackupRunBar
            which="share"
            runs={runs}
            running={running}
            onOpen={() => setProgressOpen(true)}
            onStarted={() => void refresh()}
            testId="server-save-backup-run"
          />
        </div>
      )}
      {progressOpen && (
        <BackupProgressModal which="share" open onClose={() => setProgressOpen(false)} owners={owners} />
      )}
    </section>
  );
}
