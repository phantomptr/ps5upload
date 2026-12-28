import { Toggle } from "../../components";
import type { CheatsStatusResponse } from "../../api/ps5";
import { useTr } from "../../state/lang";

/** "Allow cheats that change program code" (#1389), kept on the PS5. Nothing on firmware before
 *  14.00 and with a helper that hasn't got the setting: neither reports it. */
export function CodeCheatsSwitch({
  status,
  busy,
  onChange,
}: {
  status: Pick<CheatsStatusResponse, "code_cheats">;
  busy: boolean;
  onChange: (allow: boolean) => void;
}) {
  const tr = useTr();
  if (typeof status.code_cheats !== "boolean") return null;
  return (
    <div
      className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-3"
      data-testid="cheats-code-switch"
    >
      <Toggle
        checked={status.code_cheats}
        disabled={busy}
        onChange={onChange}
        label={tr("cw_cheats_code_allow", undefined, "Allow cheats that change program code")}
        hint={tr(
          "cw_cheats_code_allow_hint",
          undefined,
          "On some PS5s with firmware 14, the PS5 crashes when such a cheat is switched on. On others it worked.",
        )}
      />
    </div>
  );
}
