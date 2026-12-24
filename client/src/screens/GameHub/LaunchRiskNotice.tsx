import type { CollectionLocation } from "../../api/collection";
import { Callout } from "../../components";
import { useTr } from "../../state/lang";

/**
 * Top of the game page: the copies with a dlcldr.prx that is known to crash the PS5 when the game
 * starts (`launch_risk`, from the engine). Nothing when no copy has one.
 */
export function LaunchRiskNotice({ copies }: { copies: CollectionLocation[] }) {
  const tr = useTr();
  const risky = copies.filter((l) => !!l.pkg?.launch_risk);
  if (risky.length === 0) return null;
  const all = risky.length === copies.length;
  return (
    <Callout
      tone="error"
      title={
        all
          ? tr("game_launch_risk_title_all", undefined, "This game may crash the PS5 when it starts")
          : tr("game_launch_risk_title_some", undefined, "Some copies may crash the PS5 when the game starts")
      }
    >
      <p>
        {tr(
          "game_launch_risk_body",
          undefined,
          "The copies below contain a version of dlcldr.prx that has crashed a PS5 on firmware 13.42 and 13.60 as the game started. After such a crash, the PS5 has to be turned on and jailbroken again.",
        )}
      </p>
      <ul className="mt-1.5 list-disc pl-5" data-testid="launch-risk-copies">
        {risky.map((l) => (
          <li key={`${l.root}|${l.path}`} className="break-all">
            {l.path.split(/[\\/]/).pop() || l.path}
          </li>
        ))}
      </ul>
    </Callout>
  );
}
