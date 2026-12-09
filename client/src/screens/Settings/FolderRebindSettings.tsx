import { useEffect, useState } from "react";

import { Toggle } from "../../components";
import { folderRebindSet, type FolderRebindState } from "../../api/consoleFiles";
import { hostOf } from "../../lib/addr";
import { humanizeCaught } from "../../lib/humanizeError";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";

/** Settings › This PS5 › Folder games (#1184): whether the helper mounts registered folder games
 *  again after the PS5 restarts. The setting is kept on the console by the helper. */
export function FolderRebindSettings({ host }: { host: string }) {
  const up = useConnectionStore((s) => s.runtimeByHost[hostOf(host.trim())]?.payloadStatus === "up");
  const [state, setState] = useState<FolderRebindState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!host || !up) return;
    let gone = false;
    folderRebindSet(host).then(
      (s) => {
        if (!gone) setState(s);
      },
      (e) => {
        if (!gone) setError(humanizeCaught(e));
      },
    );
    return () => {
      gone = true;
    };
  }, [host, up]);
  const change = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setState(await folderRebindSet(host, enabled));
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <FolderRebindView up={up} state={state} busy={busy} error={error} onChange={(on) => void change(on)} />
  );
}

export function FolderRebindView({
  up,
  state,
  busy,
  error,
  onChange,
}: {
  up: boolean;
  state: FolderRebindState | null;
  busy: boolean;
  error: string | null;
  onChange: (enabled: boolean) => void;
}) {
  const tr = useTr();
  const ready = up && state?.supported ? state : null;
  return (
    <div className="space-y-2 text-sm">
      <Toggle
        checked={ready ? ready.enabled : true}
        disabled={!ready || busy}
        onChange={onChange}
        label={tr("folder_rebind_label", undefined, "Mount registered folder games again after a restart")}
        hint={tr(
          "folder_rebind_hint",
          undefined,
          "A registered game folder stays mounted only until the PS5 restarts. On: the helper mounts each one again when it starts and every minute after, and leaves them all alone while a mount payload runs. Off: the helper never mounts or unmounts a game folder by itself, for when a mount payload handles all your games. On by default.",
        )}
      />
      {!up && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr("folder_rebind_connect", undefined, "Connect to this PS5's helper to change this.")}
        </p>
      )}
      {up && state?.supported === false && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr("folder_rebind_update", undefined, "Update the helper on this PS5 to change this.")}
        </p>
      )}
      {ready?.enabled && ready.mounter && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "folder_rebind_mounter",
            undefined,
            "A mount payload runs on this PS5 now: the helper leaves every folder game to it.",
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
    </div>
  );
}
