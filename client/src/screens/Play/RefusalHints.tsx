import { Button } from "../../components";
import { SendHelperButton } from "../../components/SendHelperButton";
import { hostOf } from "../../lib/addr";
import { refusalContext } from "../../lib/rpRefusals";
import { useConnectionStore } from "../../state/connection";
import { useTr } from "../../state/lang";
import { useRosterStore } from "../../state/roster";

/**
 * What to check first when the PS5 refused to start Remote Play (#1016), from what the app knows
 * about the consoles: the helper not running on this one, this one only just answering again,
 * or another saved console being the one that answers. Nothing when none of that is so; the
 * refusal's own words and code stay in the card above and below this.
 */
export function RefusalHints({ host, name, onRetry }: { host: string; name: string; onRetry: () => void }) {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const runtimeByHost = useConnectionStore((s) => s.runtimeByHost);
  const connected = useConnectionStore((s) => hostOf(s.host));
  const ctx = refusalContext(host, profiles, runtimeByHost);
  const other = ctx.answering;
  if (!ctx.helperDown && !ctx.justBack && !other) return null;
  return (
    <div className="mb-2 space-y-2" data-testid="rp-refusal-hints">
      {ctx.helperDown && (
        <div data-testid="rp-refusal-helper">
          <p>
            {tr(
              "rp_refused_helper_down",
              { name },
              `PS5Upload's helper is not running on ${name}. If the PS5 restarted, or you ran the jailbreak again, send the helper first, then try again.`,
            )}
          </p>
          {connected === (hostOf(host) || host) && (
            <div className="mt-1">
              <SendHelperButton size="sm" />
            </div>
          )}
        </div>
      )}
      {ctx.justBack && (
        <p data-testid="rp-refusal-just-back">
          {tr(
            "rp_refused_just_back",
            { name },
            `${name} was not answering a few minutes ago. It may still be starting up or recovering. If it keeps refusing, restart it fully (not rest mode) and try again.`,
          )}
        </p>
      )}
      {other && (
        <div data-testid="rp-refusal-other">
          <p>
            {tr(
              "rp_refused_other_console",
              { name, other: other.name },
              `Play is set to ${name}, but ${other.name} is the console that answers now.`,
            )}
          </p>
          <Button
            size="sm"
            className="mt-1"
            onClick={() => useRosterStore.getState().setActive(other.id)}
            data-testid="rp-refusal-switch"
          >
            {tr("rp_refused_switch", { other: other.name }, `Switch to ${other.name}`)}
          </Button>
        </div>
      )}
      <Button size="sm" variant="secondary" onClick={onRetry} data-testid="rp-refusal-retry">
        {tr("rp_refused_try_again", undefined, "Try again")}
      </Button>
    </div>
  );
}
