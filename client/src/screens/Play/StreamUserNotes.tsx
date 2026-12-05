// Which PS5 user a stream plays as, on Play, and the way to a second one (#1041). The words and
// the rules are in streamUser.ts.

import { UserRound } from "lucide-react";
import { useNavigate } from "react-router";

import { Button, Callout } from "../../components";
import { useTr } from "../../state/lang";
import { ADD_USER_PATH } from "./streamUser";

/** "Streams as: <user>" (only when the pairing names its user; with several users the Play as
 *  picker shows it instead) and "Stream as another user…", which opens Set up's guide. */
export function StreamsAs({ name, testId = "rp-streams-as" }: { name: string | null; testId?: string }) {
  const tr = useTr();
  const navigate = useNavigate();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs" data-testid={testId}>
      {name && (
        <span className="flex min-w-0 items-center gap-1">
          <UserRound size={13} className="shrink-0 text-[var(--color-muted)]" aria-hidden />
          <span className="shrink-0 text-[var(--color-muted)]">{tr("rp_streams_as", undefined, "Streams as")}:</span>
          <span className="min-w-0 truncate font-medium" data-testid={`${testId}-name`}>
            {name}
          </span>
        </span>
      )}
      <button
        type="button"
        className="min-h-8 font-medium text-[var(--color-accent)] hover:underline"
        onClick={() => navigate(ADD_USER_PATH)}
        data-testid={`${testId}-other`}
      >
        {tr("rp_stream_as_other", undefined, "Stream as another user…")}
      </button>
    </div>
  );
}

/** Before the couch controller picks a user: the user in use on the PS5 is the one this stream
 *  plays as. Only a note, nothing waits on it. */
export function SameUserHeadsUp({ name, testId = "rp-same-user" }: { name: string | null; testId?: string }) {
  const tr = useTr();
  const navigate = useNavigate();
  return (
    <div data-testid={testId}>
      <Callout
        tone="warn"
        title={tr("rp_same_user_title", undefined, "Playing on the PS5 too?")}
        action={
          <Button size="sm" variant="secondary" onClick={() => navigate(ADD_USER_PATH)} data-testid={`${testId}-other`}>
            {tr("rp_stream_as_other", undefined, "Stream as another user…")}
          </Button>
        }
      >
        {name
          ? tr(
              "rp_same_user_body",
              { user: name },
              `You're signed in on the PS5 as ${name}, the same user this stream uses. If you pick ${name} on the PS5's controller, the stream ends. To play on the couch, stream as a second PS5 user.`,
            )
          : tr(
              "rp_same_user_body_anon",
              undefined,
              "The user in use on the PS5 is the same user this stream uses. If you pick that user on the PS5's controller, the stream ends. To play on the couch, stream as a second PS5 user.",
            )}
      </Callout>
    </div>
  );
}

/** Under the end message for a takeover by the stream's own user: the way to a second user. */
export function SameUserEndAction() {
  const tr = useTr();
  const navigate = useNavigate();
  return (
    <Button size="sm" variant="primary" onClick={() => navigate(ADD_USER_PATH)} data-testid="rp-err-same-user-other">
      {tr("rp_stream_as_other", undefined, "Stream as another user…")}
    </Button>
  );
}
