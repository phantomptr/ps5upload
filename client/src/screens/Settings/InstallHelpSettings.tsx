import { useEffect, useState } from "react";

import { installHelpGet, installHelpSet, type InstallHelpSetting } from "../../api/installHelp";
import { Toggle } from "../../components";
import { humanizeCaught } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";

/** While on, how the console was last found is read again this often (the engine answers from memory). */
const REFRESH_MS = 5000;

/** Settings › This PS5 › Installing from the PS5's own page (#1170): this computer installs games
 *  from a network share when the PS5's page asks. The engine keeps the setting, per console. */
export function InstallHelpSettings({ host }: { host: string }) {
  const [state, setState] = useState<InstallHelpSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = state?.on ?? false;
  useEffect(() => {
    if (!host) return;
    let gone = false;
    const read = () =>
      installHelpGet(host).then(
        (s) => {
          if (gone) return;
          setState(s);
          setError(null);
        },
        (e) => {
          if (!gone) setError(humanizeCaught(e));
        },
      );
    void read();
    const timer = on ? window.setInterval(() => void read(), REFRESH_MS) : null;
    return () => {
      gone = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [host, on]);
  const change = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setState(await installHelpSet(host, next));
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setBusy(false);
    }
  };
  return <InstallHelpView state={state} busy={busy} error={error} onChange={(v) => void change(v)} />;
}

export function InstallHelpView({
  state,
  busy,
  error,
  onChange,
}: {
  state: InstallHelpSetting | null;
  busy: boolean;
  error: string | null;
  onChange: (on: boolean) => void;
}) {
  const tr = useTr();
  let note: string | null = null;
  if (state?.on) {
    if (state.state === "unsupported") note = tr("folder_rebind_update", undefined, "Update the helper on this PS5 to change this.");
    else if (state.state === "away" || state.state === "unreachable")
      note = tr("install_help_away", undefined, "The PS5 isn't answering. PS5Upload keeps trying.");
    else if (state.state === "ok" && state.shares > 0)
      note = tr(
        "install_help_shares",
        { n: state.shares, total: state.sharesTotal },
        `${state.shares} of the PS5's ${state.sharesTotal} network servers are saved here too.`,
      );
    else if (state.state === "ok")
      note = tr(
        "install_help_no_shares",
        undefined,
        "None of the PS5's network servers is saved here yet. Save the same server, port and share in PS5Upload on this computer.",
      );
  }
  return (
    <div className="space-y-2 text-sm">
      <Toggle
        checked={state?.on ?? false}
        disabled={!state || busy}
        onChange={onChange}
        label={tr("install_help_label", undefined, "Install for the PS5 page")}
        hint={tr(
          "install_help_hint",
          undefined,
          "On the PS5's own page, a game on a network server can then be installed through this computer, which can use the PS5's USB network adapter. This computer (or the NAS running PS5Upload in Docker) must stay on and have the same server saved. Off by default.",
        )}
      />
      {note && <p className="text-xs text-[var(--color-muted)]">{note}</p>}
      {error && (
        <p role="alert" className="text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
    </div>
  );
}
