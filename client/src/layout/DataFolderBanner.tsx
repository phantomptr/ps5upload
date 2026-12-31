import { useEffect, useState } from "react";
import { FolderLock } from "lucide-react";

import { dataFolderText, fetchDataFolderProblem, type DataFolderProblem } from "../lib/dataFolder";
import { useDocumentVisible } from "../lib/visibility";
import { useConnectionStore } from "../state/connection";
import { useTr } from "../state/lang";

/** Asked again this often while something is wrong, so the banner goes once it is repaired. */
const REFRESH_MS = 30_000;

export function DataFolderBannerView({ problem }: { problem: DataFolderProblem | null }) {
  const tr = useTr();
  if (!problem) return null;
  const { title, body, todo } = dataFolderText(problem, tr);
  return (
    <div
      role="alert"
      className="mx-3 mt-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-bad)_35%,transparent)] bg-[var(--color-bad-soft)] px-4 py-2.5 backdrop-blur-xl md:mx-5 text-[var(--color-text)]"
    >
      <div className="flex min-w-0 items-start gap-3">
        <FolderLock size={18} className="mt-0.5 shrink-0 text-[var(--color-bad)]" aria-hidden />
        <div className="min-w-0 flex-1 text-sm">
          <p>
            <span className="font-medium">{title}</span> {body} {todo}
          </p>
          {problem.command && !problem.restart && (
            <code className="mt-1 block select-all break-all font-mono text-xs" dir="ltr">
              {problem.command}
            </code>
          )}
        </div>
      </div>
    </div>
  );
}

/** Shown on every screen while the engine can't keep anything (engine state_io.rs). */
export default function DataFolderBanner() {
  const engineStatus = useConnectionStore((s) => s.engineStatus);
  const visible = useDocumentVisible();
  const [problem, setProblem] = useState<DataFolderProblem | null>(null);
  const wrong = problem !== null;

  useEffect(() => {
    if (!visible || engineStatus === "down") return;
    let cancelled = false;
    const read = () => {
      fetchDataFolderProblem()
        .then((p) => {
          if (!cancelled) setProblem(p);
        })
        // The engine is down or busy: what was shown stays.
        .catch(() => undefined);
    };
    read();
    const id = wrong ? window.setInterval(read, REFRESH_MS) : undefined;
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [visible, engineStatus, wrong]);

  return <DataFolderBannerView problem={problem} />;
}
