import type { CollectionLocation } from "../../api/collection";
import { Callout } from "../../components";
import { useTr } from "../../state/lang";

/**
 * Top of the game page: the copies whose DLC unlocker may crash the PS5 when the game starts
 * (the OpenOrbis build of dlcldr.prx). Nothing when no copy has one.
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
          : tr(
              "game_launch_risk_title_some",
              { n: risky.length },
              "{n} of these copies may crash the PS5 when the game starts",
            )
      }
    >
      <p>
        {tr(
          "game_launch_risk_body",
          undefined,
          "Repacks that unlock DLC with the OpenOrbis build of dlcldr.prx may crash the console (kernel panic) when the game starts. Use the game, update and DLC packages instead, or a repack made with the unlocker's 7.x-fix build.",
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
