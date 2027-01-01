import { useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, Eraser, Fan as FanIcon, Rocket } from "lucide-react";

import { Cleanup } from "../cleanup/Cleanup";
import { Fan } from "../fan/Fan";
import { Payloads } from "../payloads/Payloads";
import { Processes } from "../processes/Processes";
import type { SectionContext } from "../sections";
import { t } from "../strings";
import { refocusIfLost } from "../ui/restoreFocus";

export type SystemView = "fan" | "processes" | "payloads" | "cleanup";

/** The view a System opening asks for (`view=`), else Fan. */
export function systemViewOf(params: Record<string, string> | null): SystemView {
  const v = params?.view;
  return v === "processes" || v === "payloads" || v === "cleanup" ? v : "fan";
}

/**
 * System: the console's own upkeep, one Rail entry with a switch under the title, like Games:
 * the fan, what is running, the payloads that can be started (beside Processes, which shows and
 * stops them), and clean up, one press apart.
 */
export function SystemSection({ ctx }: { ctx: SectionContext }) {
  const [view, setView] = useState<SystemView>(() => systemViewOf(ctx.params));
  // Each view draws the switch itself, so the pressed button goes with the old view: the focus
  // goes to the same button in the new one.
  const shown = useRef(view);
  useEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    refocusIfLost(document.querySelector(".cw-content"), [`[data-action="system-view-${view}"]`]);
  }, [view]);
  const button = (v: SystemView, icon: ReactNode, label: string) => (
    <button
      type="button"
      className="cw-focusable cw-button"
      aria-pressed={view === v}
      data-action={`system-view-${v}`}
      onClick={() => setView(v)}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
  const switcher = (
    <div className="cw-toolbar" role="group" aria-label={t("cw_system_title")}>
      {button("fan", <FanIcon aria-hidden />, t("cw_fan_title"))}
      {button("processes", <Activity aria-hidden />, t("cw_procs_title"))}
      {button("payloads", <Rocket aria-hidden />, t("cw_payloads_title"))}
      {button("cleanup", <Eraser aria-hidden />, t("cw_cleanup_title"))}
    </div>
  );
  return view === "processes" ? (
    <Processes ctx={ctx} switcher={switcher} />
  ) : view === "payloads" ? (
    <Payloads switcher={switcher} />
  ) : view === "cleanup" ? (
    <Cleanup ctx={ctx} switcher={switcher} />
  ) : (
    <Fan switcher={switcher} />
  );
}
