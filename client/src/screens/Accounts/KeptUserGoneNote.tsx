import { useState } from "react";
import { Button, Callout } from "../../components";
import { useTr } from "../../state/lang";
import { forgetAccountId, keptUsersGone } from "./accountIdMemory";

/** English for the one cause known (#971), shared by every place that says it. */
export const LANGUAGE_CAUSE_EN =
  "This is known to happen on a PS5 whose system language was changed away from the one it was sold with (for example Japan models). Switch the PS5 back to its original language, create or pick the user again on the PS5, then set the account ID again. After that you may be able to change the language back.";

/** A user this app set an account ID for is no longer on the PS5 (#971): said where the users
 *  are listed, with the one cause known and what to do. Shown until read. */
export function KeptUserGoneNote({ host, knownUids }: { host: string; knownUids: readonly number[] }) {
  const tr = useTr();
  // Forgetting one changes storage, not state: count to draw again.
  const [, setRead] = useState(0);
  const gone = keptUsersGone(host, knownUids);
  if (gone.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="account-id-user-gone">
      {gone.map((g) => {
        const user = g.name.trim() || `0x${g.uid.toString(16).padStart(8, "0")}`;
        return (
          <Callout
            key={g.uid}
            tone="warn"
            title={tr("play_setup_user_gone_title", { user }, `${user} is no longer on the PS5`)}
          >
            <div className="space-y-2">
              <p>
                {tr(
                  "profile.accountId.user_gone_body",
                  { user, id: g.id },
                  `This app set account ID ${g.id} for ${user}, and the PS5 no longer lists that user. If you did not delete it yourself, the PS5 removed it after the change.`,
                )}
              </p>
              <p>{tr("profile.accountId.language_cause", undefined, LANGUAGE_CAUSE_EN)}</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  forgetAccountId(host, g.uid);
                  setRead((n) => n + 1);
                }}
                data-testid="account-id-user-gone-ok"
              >
                {tr("ok", undefined, "OK")}
              </Button>
            </div>
          </Callout>
        );
      })}
    </div>
  );
}
