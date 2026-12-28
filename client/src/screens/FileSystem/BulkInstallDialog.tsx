import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, PackagePlus } from "lucide-react";

import { pkgMetadataConsole } from "../../api/ps5";
import { Button, Modal } from "../../components";
import { consoleAddr } from "../../lib/addr";
import {
  defaultInstallOrder,
  kindOfCategory,
  moveItem,
  totalBytes,
  withoutReadParts,
  type BulkPkg,
  type BulkPlan,
  type PkgKind,
  type SkipReason,
} from "../../lib/bulkPkgInstall";
import { formatBytes } from "../../lib/format";
import { readAsContainer } from "../../lib/pkgParts";
import { useTr } from "../../state/lang";

/** Package infos read at once. */
const READ_AT_ONCE = 4;

interface Read {
  kind: PkgKind;
  title: string;
}

const KIND_KEY: Record<Exclude<PkgKind, "unknown">, [string, string]> = {
  base: ["viewer_type_game", "Game"],
  update: ["viewer_type_update", "Update"],
  dlc: ["viewer_type_dlc", "DLC"],
};

const REASON_KEY: Record<SkipReason, [string, string]> = {
  folder: ["fs_install_sel_reason_folder", "Folder"],
  not_pkg: ["fs_install_sel_reason_not_pkg", "Not a package"],
  split_part: ["fs_install_sel_reason_part", "Part of a split package: it installs with its first part"],
};

/** Install selected (#1121): the packages picked in Files, in the order they will install (base
 *  games, then updates, then DLC, by name, once their info is read; the arrows change it), their
 *  total size, and what was selected but cannot be installed. */
export function BulkInstallDialog({
  host,
  dir,
  plan: planIn,
  onCancel,
  onConfirm,
}: {
  host: string;
  /** The folder the packages are in. */
  dir: string;
  plan: BulkPlan;
  onCancel: () => void;
  onConfirm: (ordered: BulkPkg[]) => void;
}) {
  const tr = useTr();
  // Taken once, when the dialog opens: a re-render of the screen around it must not restart
  // the reading.
  const [plan] = useState(planIn);
  const [order, setOrder] = useState<BulkPkg[]>(plan.pkgs);
  const [skipped, setSkipped] = useState(plan.skipped);
  const [reads, setReads] = useState<Map<string, Read>>(new Map());
  const [reading, setReading] = useState(plan.pkgs.length > 0);
  // Once the user moved one, the order is theirs: reads finishing later never re-sort it.
  const movedRef = useRef(false);

  useEffect(() => {
    let live = true;
    const found = new Map<string, Read>();
    const parts = new Set<string>();
    const queue = [...plan.pkgs];
    const worker = async () => {
      // Closed before all were read: stop reading.
      for (let p = queue.shift(); p && live; p = queue.shift()) {
        const path = dir === "/" ? `/${p.name}` : `${dir}/${p.name}`;
        const m = await pkgMetadataConsole(consoleAddr(host), path).catch(() => null);
        found.set(p.name, { kind: kindOfCategory(m?.category), title: m?.title ?? "" });
        if (readAsContainer(p.name, m)) parts.add(p.name);
        if (live) setReads(new Map(found));
      }
    };
    void Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, queue.length) }, worker)).then(() => {
      if (!live) return;
      setReading(false);
      if (parts.size) {
        setSkipped(withoutReadParts(plan.pkgs, plan.skipped, parts).skipped);
        setOrder((cur) => withoutReadParts(cur, [], parts).pkgs);
      }
      setOrder((cur) => (movedRef.current ? cur : defaultInstallOrder(cur, (x) => found.get(x.name)?.kind ?? "unknown")));
    });
    return () => {
      live = false;
    };
  }, [host, dir, plan]);

  const move = (i: number, delta: number) => {
    movedRef.current = true;
    setOrder((cur) => moveItem(cur, i, delta));
  };

  const removable = /^\/mnt\/(usb|ext)/i.test(dir);
  const n = order.length;
  const size = formatBytes(totalBytes(order));

  return (
    <Modal
      open
      onClose={onCancel}
      size="lg"
      titleIcon={<PackagePlus size={18} />}
      title={tr("fs_install_sel_title", { n }, `Install packages (${n})`)}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <span className="me-auto text-xs text-[var(--color-muted)]" data-testid="bulk-install-total">
            {tr("fs_install_sel_total", { size }, `Total size: ${size}`)}
          </span>
          <Button variant="ghost" onClick={onCancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button
            variant="primary"
            leftIcon={<PackagePlus size={14} />}
            disabled={n === 0 || reading}
            onClick={() => onConfirm(order)}
            data-testid="bulk-install-confirm"
          >
            {tr("fs_install_sel_go", { n }, `Install (${n})`)}
          </Button>
        </div>
      }
    >
      <div className="grid gap-3 text-sm">
        <p className="text-[var(--color-muted)]">
          {tr(
            "fs_install_sel_body",
            undefined,
            "Each package is its own install in the queue, run one after another in this order. One that fails does not stop the rest.",
          )}{" "}
          {reading
            ? tr("fs_install_sel_reading", undefined, "Reading the packages…")
            : tr(
                "fs_install_sel_order_hint",
                undefined,
                "Base games come first, then updates, then DLC. Use the arrows to change the order.",
              )}
        </p>
        {removable && (
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "fs_install_confirm_body_usb",
              undefined,
              "This stages the package to internal storage (the console can't install off USB directly), installs it, then removes the staged copy. The original on your drive is untouched.",
            )}
          </p>
        )}
        <ol className="grid max-h-80 gap-1 overflow-y-auto" data-testid="bulk-install-list">
          {order.map((p, i) => {
            const r = reads.get(p.name);
            const kind = r && r.kind !== "unknown" ? KIND_KEY[r.kind] : null;
            return (
              <li
                key={p.name}
                data-bulk-pkg={p.name}
                className="flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1.5"
              >
                <span className="w-5 shrink-0 text-end text-xs tabular-nums text-[var(--color-muted)]">{i + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-xs" title={p.name}>
                    {p.name}
                  </span>
                  {(kind || r?.title) && (
                    <span className="block truncate text-[11px] text-[var(--color-muted)]">
                      {[kind ? tr(kind[0], undefined, kind[1]) : "", r?.title ?? ""].filter(Boolean).join(" · ")}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-[var(--color-muted)]">{formatBytes(p.size)}</span>
                <button
                  type="button"
                  onClick={() => move(i, -1)}
                  disabled={i === 0}
                  aria-label={`${tr("queue_move_up", undefined, "Move up")}: ${p.name}`}
                  title={tr("queue_move_up", undefined, "Move up")}
                  className="rounded-full border border-[var(--glass-edge)] p-1 hover:bg-[var(--color-float)] disabled:opacity-40"
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  type="button"
                  onClick={() => move(i, 1)}
                  disabled={i === n - 1}
                  aria-label={`${tr("queue_move_down", undefined, "Move down")}: ${p.name}`}
                  title={tr("queue_move_down", undefined, "Move down")}
                  className="rounded-full border border-[var(--glass-edge)] p-1 hover:bg-[var(--color-float)] disabled:opacity-40"
                >
                  <ArrowDown size={12} />
                </button>
              </li>
            );
          })}
        </ol>
        {skipped.length > 0 && (
          <div data-testid="bulk-install-skipped">
            <div className="mb-1 text-[11px] font-semibold uppercase text-[var(--color-muted)]">
              {tr("fs_install_sel_skipped", { n: skipped.length }, `Not installable, skipped (${skipped.length})`)}
            </div>
            <ul className="grid max-h-32 gap-0.5 overflow-y-auto text-xs">
              {skipped.map((s) => (
                <li key={s.name} className="flex items-center gap-2" data-bulk-skip={s.name}>
                  <span className="min-w-0 flex-1 truncate font-mono text-[var(--color-muted)]" title={s.name}>
                    {s.name}
                  </span>
                  <span className="shrink-0 text-[var(--color-muted)]">
                    {tr(REASON_KEY[s.reason][0], undefined, REASON_KEY[s.reason][1])}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
