import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { formatBytes } from "../../lib/format";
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
import { ApiError } from "../api";
import { t } from "../strings";
import { Modal } from "../ui/Modal";
import { joinPath } from "./move";
import { pkgInfo, type PkgInfo } from "./pkg";

/** The kind a package's info says, from its category, else from the helper's own kind. */
export function kindOfInfo(info: Pick<PkgInfo, "category" | "kind"> | null): PkgKind {
  if (!info) return "unknown";
  const k = kindOfCategory(info.category);
  if (k !== "unknown") return k;
  if (info.kind === "game" || info.kind === "app") return "base";
  if (info.kind === "patch") return "update";
  if (info.kind === "dlc") return "dlc";
  return "unknown";
}

const KIND_KEY: Record<PkgKind, string | null> = {
  base: "cw_pkg_kind_game",
  update: "cw_pkg_kind_patch",
  dlc: "cw_pkg_kind_dlc",
  unknown: null,
};

const REASON_KEY: Record<SkipReason, string> = {
  folder: "cw_files_install_sel_folder",
  not_pkg: "cw_files_install_sel_not_pkg",
  split_part: "cw_files_install_sel_part",
};

/**
 * Install selected (#1121): the packages among the selection, in the order the console's queue
 * will install them (base games, then updates, then DLC, by name, once their info is read; ▲ / ▼
 * move one), their total size, and what cannot be installed (skipped). Install adds each to the
 * queue as its own item.
 */
export function BulkInstallDialog({
  dir,
  plan: planIn,
  readInfo = true,
  onInstall,
  onCancel,
}: {
  dir: string;
  /** Read once, when the dialog opens: the screen around it re-renders (and rebuilds the plan)
   *  on every jobs poll, which must not restart the reading. */
  plan: BulkPlan;
  /** Read each package's info for the order (not on a network share: it is not read there). */
  readInfo?: boolean;
  onInstall: (ordered: BulkPkg[]) => void;
  onCancel: () => void;
}) {
  const [plan] = useState(planIn);
  const [order, setOrder] = useState<BulkPkg[]>(plan.pkgs);
  const [skipped, setSkipped] = useState(plan.skipped);
  const [kinds, setKinds] = useState<Map<string, PkgKind>>(new Map());
  const [reading, setReading] = useState(readInfo && plan.pkgs.length > 0);
  const moved = useRef(false);

  useEffect(() => {
    if (!readInfo) return;
    let live = true;
    const found = new Map<string, PkgKind>();
    const parts = new Set<string>();
    void (async () => {
      // One at a time: the helper reads each from the drive.
      for (const p of plan.pkgs) {
        const info = await pkgInfo(joinPath(dir, p.name)).catch((e: unknown) => {
          // #1391: a `Game_sc.pkg` that is only the last file of its set.
          if (e instanceof ApiError && e.code === "pkg_later_part") parts.add(p.name);
          return null;
        });
        if (!live) return;
        found.set(p.name, kindOfInfo(info));
        setKinds(new Map(found));
      }
      setReading(false);
      if (parts.size) {
        setSkipped(withoutReadParts(plan.pkgs, plan.skipped, parts).skipped);
        setOrder((cur) => withoutReadParts(cur, [], parts).pkgs);
      }
      if (!moved.current) setOrder((cur) => defaultInstallOrder(cur, (x) => found.get(x.name) ?? "unknown"));
    })();
    return () => {
      live = false;
    };
  }, [dir, plan, readInfo]);

  const move = (i: number, delta: number) => {
    moved.current = true;
    setOrder((cur) => moveItem(cur, i, delta));
  };
  const n = order.length;
  const title = t("cw_files_install_sel_title", { n });
  return (
    <Modal label={title} className="cw-bulk-install" onBack={onCancel}>
      <h2 className="cw-sheet-title">{title}</h2>
      <p className="cw-dim">
        {t("cw_files_install_sel_body")} {reading ? t("cw_files_install_sel_reading") : t("cw_files_install_sel_order")}
      </p>
      <ol className="cw-bi-rows" data-bi-list>
        {order.map((p, i) => {
          const key = KIND_KEY[kinds.get(p.name) ?? "unknown"];
          return (
            <li key={p.name} className="cw-bi-row" data-bi-pkg={p.name}>
              <span className="cw-dim cw-bi-n">{i + 1}</span>
              <span className="cw-bi-name">
                <span className="cw-mono">{p.name}</span>
                {key ? <span className="cw-dim cw-bi-kind">{t(key)}</span> : null}
              </span>
              <span className="cw-dim">{formatBytes(p.size)}</span>
              <button
                type="button"
                className="cw-focusable cw-button cw-bi-move"
                data-bi-up={p.name}
                aria-label={`${t("cw_files_install_sel_up")}: ${p.name}`}
                disabled={i === 0}
                onClick={() => move(i, -1)}
              >
                <ArrowUp aria-hidden />
              </button>
              <button
                type="button"
                className="cw-focusable cw-button cw-bi-move"
                data-bi-down={p.name}
                aria-label={`${t("cw_files_install_sel_down")}: ${p.name}`}
                disabled={i === n - 1}
                onClick={() => move(i, 1)}
              >
                <ArrowDown aria-hidden />
              </button>
            </li>
          );
        })}
      </ol>
      {skipped.length > 0 ? (
        <div className="cw-bi-skipped" data-bi-skipped>
          <p className="cw-dim">{t("cw_files_install_sel_skipped", { n: skipped.length })}</p>
          <ul className="cw-bi-rows">
            {skipped.map((s) => (
              <li key={s.name} className="cw-bi-row" data-bi-skip={s.name}>
                <span className="cw-bi-name cw-dim cw-mono">{s.name}</span>
                <span className="cw-dim">{t(REASON_KEY[s.reason])}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p>{t("cw_files_install_sel_total", { size: formatBytes(totalBytes(order)) })}</p>
      <div className="cw-dialog-buttons">
        <button type="button" className="cw-focusable cw-button" onClick={onCancel}>
          <span>{t("cw_dialog_cancel")}</span>
        </button>
        <button
          type="button"
          className="cw-focusable cw-button is-primary"
          data-action="bi-go"
          data-nav-default
          disabled={n === 0 || reading}
          onClick={() => onInstall(order)}
        >
          <span>{t("cw_files_install_sel_go", { n })}</span>
        </button>
      </div>
    </Modal>
  );
}
