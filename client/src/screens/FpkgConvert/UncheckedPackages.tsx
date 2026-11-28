// Packages a build wrote in full and never checked (#1002): the build, or the engine, stopped
// during Verify, hours after it began. The file is whole and still has its `.pkg.partial` name.
// Each one is offered its check here, which finishes it; nothing is built again, and nothing
// but the user's own Delete removes it.

import { useCallback, useEffect, useState } from "react";

import { Button, Callout } from "../../components";
import { fpkg, type UncheckedPackage } from "../../api/fpkg";
import { useFpkgConversion } from "../../state/fpkgConversion";
import { useTr } from "../../state/lang";
import { prettyBytes } from "./RunCard";

/** The packages to offer: what the output folder holds, with the failed run's own first (its
 *  folder may be another one), each once. */
export function uncheckedToList(
  found: UncheckedPackage[],
  own: { path: string; bytes: number } | undefined,
): { path: string; bytes: number }[] {
  const rest = found.filter((u) => u.path !== own?.path).map((u) => ({ path: u.path, bytes: u.bytes }));
  return own ? [own, ...rest] : rest;
}

export function UncheckedPackagesView(props: {
  packages: { path: string; bytes: number }[];
  /** The path being deleted, or asked about. */
  busy: string | null;
  confirming: string | null;
  error: string | null;
  onFinish: (path: string) => void;
  onAskDelete: (path: string | null) => void;
  onDelete: (path: string) => void;
}) {
  const tr = useTr();
  return (
    <>
      {props.packages.map((u) => (
        <Callout
          key={u.path}
          tone="warn"
          title={tr(
            "fpkg.unchecked.title",
            { path: u.path, size: prettyBytes(u.bytes) },
            "This package was written in full ({size}) but never checked: {path}",
          )}
        >
          <div className="flex flex-col gap-2" data-testid="unchecked-package">
            <div className="text-sm">
              {tr(
                "fpkg.unchecked.body",
                undefined,
                "The conversion stopped at its last step. Nothing has to be converted again: check the package and it is finished.",
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" disabled={!!props.busy} onClick={() => props.onFinish(u.path)}>
                {tr("fpkg.unchecked.finish", undefined, "Check and finish")}
              </Button>
              {props.confirming === u.path ? (
                <>
                  <Button size="sm" variant="danger" disabled={!!props.busy} onClick={() => props.onDelete(u.path)}>
                    {tr("fpkg.unchecked.delete_yes", undefined, "Yes, delete it")}
                  </Button>
                  <Button size="sm" disabled={!!props.busy} onClick={() => props.onAskDelete(null)}>
                    {tr("fpkg.unchecked.delete_no", undefined, "Keep it")}
                  </Button>
                </>
              ) : (
                <Button size="sm" disabled={!!props.busy} onClick={() => props.onAskDelete(u.path)}>
                  {tr("fpkg.unchecked.delete", undefined, "Delete it")}
                </Button>
              )}
            </div>
          </div>
        </Callout>
      ))}
      {props.error && (
        <div className="text-sm text-[var(--color-bad)]" data-testid="unchecked-error">
          {props.error}
        </div>
      )}
    </>
  );
}

/** Looks in the output folder whenever no run is going (on opening the screen, and after each
 *  run), and offers what it finds. */
export function UncheckedPackages(props: { outputDir?: string }) {
  const pipeline = useFpkgConversion((s) => s.pipeline);
  const finishWritten = useFpkgConversion((s) => s.finishWritten);
  const deleteUnchecked = useFpkgConversion((s) => s.deleteUnchecked);
  const [found, setFound] = useState<UncheckedPackage[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runningNow = pipeline.phase === "running";
  const { outputDir } = props;

  const load = useCallback(async () => {
    setFound(await fpkg.unchecked(outputDir || undefined).catch(() => []));
  }, [outputDir]);

  useEffect(() => {
    if (!runningNow) void load();
  }, [load, runningNow, pipeline.phase]);

  if (runningNow) return null;
  const own = pipeline.phase === "failed" ? pipeline.unchecked : undefined;
  const packages = uncheckedToList(found, own);
  if (packages.length === 0 && !error) return null;

  return (
    <UncheckedPackagesView
      packages={packages}
      busy={busy}
      confirming={confirming}
      error={error}
      onAskDelete={setConfirming}
      onFinish={(path) => {
        setError(null);
        // The failed run's own goes on as that run was to (its install, on its console).
        void finishWritten(path === own?.path ? undefined : path, { outputDir: outputDir || undefined });
      }}
      onDelete={(path) => {
        setBusy(path);
        setError(null);
        void deleteUnchecked(path)
          .catch((e) => setError(e instanceof Error ? e.message : String(e)))
          .finally(() => {
            setBusy(null);
            setConfirming(null);
            void load();
          });
      }}
    />
  );
}
