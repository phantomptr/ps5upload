import { Button, Select, Toggle } from "../../components";
import { isDefaultMap, PAD_CONTROLS, setMapping, type PadControl, type PadTarget } from "../../lib/rpButtonMap";
import { useTr } from "../../state/lang";
import { useRemotePlayStore } from "../../state/remotePlay";

/** Change which PS5 button each controller button sends, saved on this device with the other
 *  Remote Play settings. Works on every controller the same way (lib/rpButtonMap.ts). */
export function ButtonRemap() {
  const tr = useTr();
  const map = useRemotePlayStore((s) => s.prefs.buttonMap);
  const psCombo = useRemotePlayStore((s) => s.prefs.psCombo);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  const name = (id: PadControl) => {
    const c = PAD_CONTROLS.find((x) => x.id === id)!;
    // The same names as the keyboard list (rp_action_*); symbols and L1-R3 need none.
    return /[a-z]/.test(c.label) ? tr(`rp_action_${c.id}`, undefined, c.label) : c.label;
  };
  const options = [
    ...PAD_CONTROLS.map((c) => ({ value: c.id, label: name(c.id) })),
    // For a controller with no touchpad.
    { value: "swipe_up", label: tr("rp_action_swipe_up", undefined, "Touchpad swipe up") },
    { value: "swipe_down", label: tr("rp_action_swipe_down", undefined, "Touchpad swipe down") },
    { value: "swipe_left", label: tr("rp_action_swipe_left", undefined, "Touchpad swipe left") },
    { value: "swipe_right", label: tr("rp_action_swipe_right", undefined, "Touchpad swipe right") },
    { value: "none", label: tr("rp_buttons_none", undefined, "Nothing") },
  ];
  return (
    <div className="space-y-2" data-testid="rp-button-map">
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "rp_buttons_hint",
          undefined,
          "What each controller button sends to the PS5. The keyboard has its own list below.",
        )}
      </p>
      <div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
        {PAD_CONTROLS.map((c) => (
          <div key={c.id} className="flex items-center justify-between gap-2">
            <span>{name(c.id)}</span>
            <Select
              block={false}
              className="w-40"
              aria-label={name(c.id)}
              value={map[c.id] ?? c.id}
              onChange={(e) =>
                setPrefs({ buttonMap: setMapping(map, c.id, e.target.value as PadTarget) })
              }
              data-testid={`rp-button-${c.id}`}
              options={options}
            />
          </div>
        ))}
      </div>
      {/* For a controller whose own home button the system takes (an Xbox button on Windows). */}
      <div data-testid="rp-ps-combo">
        <Toggle
          checked={psCombo}
          onChange={(v) => setPrefs({ psCombo: v })}
          label={tr("rp_ps_combo", undefined, "Create + Options together send PS")}
        />
        <p className="mt-1 text-xs text-[var(--color-muted)]">
          {tr(
            "rp_ps_combo_hint",
            undefined,
            "For a controller whose home button never reaches the PS5. Hold both for a long press. On an Xbox controller they are View and Menu. Off by default, as some games use the two together.",
          )}
        </p>
      </div>
      <Button size="sm" disabled={isDefaultMap(map)} onClick={() => setPrefs({ buttonMap: {} })}>
        {tr("rp_keys_reset", undefined, "Reset to defaults")}
      </Button>
    </div>
  );
}
