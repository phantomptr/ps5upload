import { useEffect, useState } from "react";

import type { SavedArchivePasswords as Saved } from "../../api/archivePasswords";
import { archivePasswordsApi } from "../../api/archivePasswords";
import { Button } from "../../components";
import {
  changeArchivePasswords,
  loadArchivePasswords,
  maskedArchivePassword,
  useArchivePasswordsStore,
} from "../../state/archivePasswords";
import { useTr } from "../../state/lang";

/** The saved archive passwords (#1436): how many there are, one more, one less. The engine
 *  keeps them and tries them before it asks for one; this page never has one of them, only what
 *  the engine shows of each. Nothing is shown for an engine that keeps no such list. */
export function SavedArchivePasswords() {
  const saved = useArchivePasswordsStore((s) => s.saved);
  useEffect(() => {
    void loadArchivePasswords();
  }, []);
  const [error, setError] = useState<string | null>(null);
  const run = (change: () => Promise<Saved>) => {
    setError(null);
    return changeArchivePasswords(change).then(
      () => true,
      (e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      },
    );
  };
  return saved ? <SavedArchivePasswordsView saved={saved} error={error} run={run} /> : null;
}

export function SavedArchivePasswordsView({
  saved,
  error,
  run,
}: {
  saved: Saved;
  error: string | null;
  /** Runs a change; true when the engine took it. */
  run: (change: () => Promise<Saved>) => Promise<boolean>;
}) {
  const tr = useTr();
  const [pw, setPw] = useState("");
  const full = saved.count >= saved.max;
  return (
    <details
      className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mt-3 text-xs"
      data-testid="saved-archive-passwords"
    >
      <summary className="cursor-pointer px-3 py-2 text-[var(--color-text)]">
        {tr("arcpw.title", { count: saved.count }, "Saved archive passwords ({count})")}
      </summary>
      <div className="px-3 pb-3">
        <p className="mb-2 text-[var(--color-muted)]">
          {tr(
            "arcpw.help",
            undefined,
            "PS5Upload tries these first when a RAR archive needs a password, and asks only when none of them fits. They are kept on the computer PS5Upload runs on, never on the PS5.",
          )}
        </p>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (pw && !full)
              void run(() => archivePasswordsApi.add(pw)).then((ok) => {
                if (ok) setPw("");
              });
          }}
        >
          <input
            type="password"
            autoComplete="off"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            placeholder={tr("upload_rar_password_placeholder", "Password")}
            aria-label={tr("upload_rar_password_placeholder", "Password")}
            className="input w-44"
            disabled={full}
          />
          <Button type="submit" variant="secondary" size="sm" disabled={!pw || full}>
            {tr("add", undefined, "Add")}
          </Button>
          <span className="tabular-nums text-[var(--color-muted)]">
            {saved.count} / {saved.max}
          </span>
        </form>
        {error && (
          <p role="alert" className="mt-2 text-[var(--color-bad)]">
            {error}
          </p>
        )}
        {saved.passwords.length > 0 && (
          <ul className="mt-2 flex flex-col gap-1">
            {saved.passwords.map((p) => (
              <li key={p.id} className="flex items-center gap-2">
                <span dir="ltr" className="font-mono">
                  {maskedArchivePassword(p)}
                </span>
                <span className="tabular-nums text-[var(--color-muted)]">({p.length})</span>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`${tr("remove", undefined, "Remove")}: ${maskedArchivePassword(p)} (${p.length})`}
                  onClick={() => void run(() => archivePasswordsApi.remove(p.id))}
                >
                  {tr("remove", undefined, "Remove")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {saved.passwords.length > 1 && (
          <Button variant="ghost" size="sm" className="mt-1" onClick={() => void run(() => archivePasswordsApi.clear())}>
            {tr("queue_clear", undefined, "Clear all")}
          </Button>
        )}
      </div>
    </details>
  );
}
