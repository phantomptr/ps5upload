import type { CollectionLocation } from "../../api/collection";
import { Callout } from "../../components";
import { useTr } from "../../state/lang";

/** The copies' file names, as a list. */
function CopyNames({ copies, testId }: { copies: CollectionLocation[]; testId: string }) {
  return (
    <ul className="mt-1.5 list-disc ps-5" data-testid={testId}>
      {copies.map((l) => (
        <li key={`${l.root}|${l.path}`} className="break-all">
          {l.path.split(/[\\/]/).pop() || l.path}
        </li>
      ))}
    </ul>
  );
}

/**
 * Top of the game page: the copies that crash the PS5's system software while they are installed
 * (`addon_id_risk`, from the engine, #1382). Nothing when no copy does.
 */
export function AddonIdRiskNotice({ copies }: { copies: CollectionLocation[] }) {
  const tr = useTr();
  const risky = copies.filter((l) => !!l.pkg?.addon_id_risk);
  if (risky.length === 0) return null;
  return (
    <Callout tone="error" title={tr("game_addon_id_risk_title", undefined, "This game can crash the PS5 while it's installed")}>
      <p>
        {tr(
          "game_addon_id_risk_body",
          undefined,
          "The copies below have damaged add-on IDs in their param.sfo. Other people's PS5s crashed about 3 minutes after every start with such a game installed, whichever game was running. Use another copy. A package the Workshop makes from it no longer has the damaged IDs.",
        )}
      </p>
      <CopyNames copies={risky} testId="addon-id-risk-copies" />
    </Callout>
  );
}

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
      <CopyNames copies={risky} testId="launch-risk-copies" />
    </Callout>
  );
}
