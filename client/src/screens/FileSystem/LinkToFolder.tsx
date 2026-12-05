import { useState } from "react";
import { Link2 } from "lucide-react";

import { linkProbe, type LinkClass } from "../../api/links";
import { Button } from "../../components";
import { usePhoneLayout } from "../../lib/phoneLayout";
import { useTr } from "../../state/lang";
import { LinkDownloadCard } from "../InstallPackage/LinkDownloadCard";
import { ConsoleDownload } from "./ConsoleDownload";
import { revealAboveKeyboard } from "./phoneFiles";

/** Files › More › Download from a link (#872): paste a link and its file is saved into the
 *  folder that is open. A package is saved like any other file; nothing is installed.
 *  Two ways: this computer fetches it and streams it over (HTTPS certificates are checked), or
 *  the PS5 downloads it itself (ConsoleDownload: this computer can be off; HTTPS is checked there too). */
export function LinkToFolder({
  host,
  dir,
  onSaved,
  onClose,
}: {
  host: string;
  /** The folder that was open when the action was chosen. */
  dir: string;
  /** The file landed: the listing is stale. */
  onSaved: () => void;
  onClose: () => void;
}) {
  const tr = useTr();
  const phone = usePhoneLayout();
  const [url, setUrl] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ url: string; info: LinkClass } | null>(null);
  const [byConsole, setByConsole] = useState(false);

  async function check() {
    const link = url.trim();
    if (!link || checking) return;
    setError(null);
    setChecking(true);
    try {
      const info = await linkProbe(link);
      if (info.kind === "refused") {
        setError(
          info.message ?? tr("linkdl.refused", undefined, "That link is not a file download."),
        );
        return;
      }
      setFound({ url: link, info });
    } catch (e) {
      setError(`${e}`);
    } finally {
      setChecking(false);
    }
  }

  const chooser = (
    <div
      className="mb-2 flex flex-wrap items-center gap-1 text-xs"
      role="radiogroup"
      aria-label={tr("fs_link_who", undefined, "Who downloads it")}
    >
      <span className="text-[var(--color-muted)]">
        {tr("fs_link_who", undefined, "Who downloads it")}:
      </span>
      {(
        [
          [false, tr("fs_link_by_pc", undefined, "This computer (checks HTTPS)"), "fs-link-by-pc"],
          [true, tr("fs_link_by_ps5", undefined, "The PS5 itself"), "fs-link-by-ps5"],
        ] as const
      ).map(([value, label, testId]) => (
        <button
          key={testId}
          type="button"
          role="radio"
          aria-checked={byConsole === value}
          onClick={() => setByConsole(value)}
          data-testid={testId}
          className={`rounded-full border px-2 py-0.5 ${
            byConsole === value
              ? "border-[var(--color-accent)] text-[var(--color-text)]"
              : "border-[var(--glass-edge)] text-[var(--color-muted)]"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );

  if (byConsole) {
    return (
      <div>
        {chooser}
        <ConsoleDownload
          host={host}
          dir={dir}
          initialUrl={url}
          onSaved={onSaved}
          onClose={onClose}
        />
      </div>
    );
  }

  if (found) {
    return (
      <LinkDownloadCard
        // A new link is a new card: its name and folder start from that link.
        key={found.url}
        host={host}
        url={found.url}
        info={found.info}
        insecureTls={false}
        fixedDir={dir}
        onDone={onSaved}
        onClose={onClose}
      />
    );
  }

  return (
    <div
      className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mb-3 p-2 text-sm"
      data-testid="fs-link-download"
    >
      {chooser}
      <div className="flex flex-wrap items-center gap-2">
        <Link2 size={14} className="shrink-0 text-[var(--color-muted)]" />
        <span className="min-w-0 break-all text-xs text-[var(--color-muted)]">
          {tr("fs_link_into", undefined, "Download from a link into")}{" "}
          <span className="font-mono">{dir}</span>
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          autoFocus
          value={url}
          placeholder="https://"
          inputMode="url"
          spellCheck={false}
          enterKeyHint="go"
          onChange={(e) => setUrl(e.target.value)}
          onFocus={(e) => revealAboveKeyboard(e.currentTarget.parentElement, phone)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void check();
            if (e.key === "Escape") onClose();
          }}
          // On a phone (#936) the link has the card's width, the buttons a line under it.
          className="input input-sm min-w-40 flex-1 text-xs phone:basis-full phone:text-base"
          aria-label={tr("fs_link_field", undefined, "Link")}
          data-testid="fs-link-url"
        />
        <Button
          size="sm"
          variant="primary"
          loading={checking}
          disabled={!url.trim() || checking}
          onClick={() => void check()}
          data-testid="fs-link-check"
          className="phone:flex-1"
        >
          {checking
            ? tr("linkdl.checking", undefined, "Checking link…")
            : tr("fs_link_check", undefined, "Check link")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose} className="phone:flex-1">
          {tr("cancel", undefined, "Cancel")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-[var(--color-bad)]">
          {error}
        </p>
      )}
    </div>
  );
}
