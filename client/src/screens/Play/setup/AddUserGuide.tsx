// Play › Set up › Add another PS5 user (#1041): pair a second user, so a stream can run as that one
// while someone plays on the PS5 as the main user. The console is read every few seconds by Set up
// (usePlaySetup), so the first step ticks by itself when the user in use on the PS5 changes.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, UserPlus, X } from "lucide-react";

import type { RemotePlayReadiness } from "../../../api/ps5";
import { Button, Callout } from "../../../components";
import type { RpUser } from "../../../state/roster";
import { useTr } from "../../../state/lang";
import { addUserStep, pairedAccounts, type AddUserStep } from "../streamUser";

type Tr = ReturnType<typeof useTr>;

/** What step 1 says about the user in use on the PS5 now. */
export function addUserStatus(tr: Tr, st: AddUserStep): string {
  switch (st.kind) {
    case "unknown":
      return tr(
        "rp_add_user_unknown",
        undefined,
        "This app can't see which user is in use on the PS5. Go on once you've switched.",
      );
    case "nobody":
      return tr("rp_add_user_nobody", undefined, "Nobody is in use on the PS5 yet. Pick the user on the PS5.");
    case "no_account":
      return tr(
        "rp_add_user_no_account",
        undefined,
        "The user in use on the PS5 has no account ID yet. The checklist below sets one up.",
      );
    case "paired_in_front":
      return st.name
        ? tr(
            "rp_add_user_already",
            { user: st.name },
            `${st.name} is in use on the PS5, and is already paired. Switch to the other user.`,
          )
        : tr(
            "rp_add_user_already_anon",
            undefined,
            "The user in use on the PS5 is already paired. Switch to the other user.",
          );
    case "new_in_front":
      return tr("rp_add_user_new", undefined, "A user that isn't paired yet is in use on the PS5. Pair it below.");
    case "added":
      return st.name
        ? tr(
            "rp_add_user_added",
            { user: st.name },
            `Paired. Play now streams as ${st.name}. On the couch, pick your main user on the PS5's controller.`,
          )
        : tr(
            "rp_add_user_added_anon",
            undefined,
            "Paired. Play now streams as this user. On the couch, pick your main user on the PS5's controller.",
          );
  }
}

export interface AddUserGuideProps {
  /** The console's paired users (Play's list). */
  users: readonly RpUser[];
  readiness: RemotePlayReadiness | null;
  /** The engine and the helper answer (pairing here needs both). */
  connected: boolean;
  /** Set up's own steps for the user in use on the PS5 are done up to Remote Play allowed. */
  userReady: boolean;
  pairing: boolean;
  pairError: string | null;
  onPair: () => void;
  /** No helper: pair with the PIN the PS5 shows instead. */
  onPin: () => void;
  onClose: () => void;
}

export function AddUserGuide({
  users,
  readiness,
  connected,
  userReady,
  pairing,
  pairError,
  onPair,
  onPin,
  onClose,
}: AddUserGuideProps) {
  const tr = useTr();
  // The users paired when the guide opened: one paired after is the one this guide added.
  const [before] = useState(() => pairedAccounts(users));
  const st = addUserStep(readiness, users, before);
  const switched = st.kind === "new_in_front" || st.kind === "added";
  const done = st.kind === "added";
  // Opened from further down (Paired PS5 users) or from Play: bring it into view.
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);
  return (
    <section
      ref={box}
      className="space-y-3 rounded-xl border border-[var(--color-accent)] p-3"
      aria-labelledby="rp-add-user-title"
      data-testid="rp-add-user"
      data-state={st.kind}
    >
      <div className="flex items-start gap-2">
        <UserPlus size={16} className="mt-0.5 shrink-0 text-[var(--color-accent)]" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <h2 id="rp-add-user-title" className="text-sm font-semibold">
            {tr("rp_add_user_title", undefined, "Add another PS5 user")}
          </h2>
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "rp_add_user_intro",
              undefined,
              "A stream always plays as the PS5 user it was paired as, and picking that same user on a controller at the PS5 ends it. To play on the PS5 while friends watch or join, pair a second user and stream as that one. Your other pairings are kept.",
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={tr("golive_close", undefined, "Close")}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded hover:bg-[var(--color-surface-3)] sm:h-7 sm:w-7"
          data-testid="rp-add-user-close"
        >
          <X size={16} />
        </button>
      </div>
      <ol className="space-y-2 text-sm">
        <GuideStep n={1} done={switched} testId="rp-add-user-step-switch">
          <p className="font-medium">{tr("rp_add_user_step_switch", undefined, "On the PS5, switch to the other user")}</p>
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "rp_add_user_step_switch_body",
              undefined,
              "Press the PS button on the PS5's controller and choose the user the stream should use, not the one you play as on the couch. Sign in if the PS5 asks.",
            )}
          </p>
          <p className="text-xs" data-testid="rp-add-user-status">
            {addUserStatus(tr, st)}
          </p>
        </GuideStep>
        <GuideStep n={2} done={done || (switched && userReady)} testId="rp-add-user-step-allow">
          <p className="font-medium">{tr("rp_add_user_step_allow", undefined, "Let that user use Remote Play")}</p>
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "rp_add_user_step_allow_body",
              undefined,
              "The checklist below checks the user in use on the PS5. If one of its steps opens (account ID, sign-in, Remote Play), do it first for this user.",
            )}
          </p>
        </GuideStep>
        <GuideStep n={3} done={done} testId="rp-add-user-step-pair">
          <p className="font-medium">{tr("rp_add_user_step_pair", undefined, "Pair this user")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              loading={pairing}
              disabled={pairing || !connected}
              onClick={onPair}
              data-testid="rp-add-user-pair"
            >
              {tr("play_setup_pair", undefined, "Pair")}
            </Button>
            <button
              type="button"
              className="text-xs font-medium text-[var(--color-accent)] hover:underline"
              onClick={onPin}
              data-testid="rp-add-user-pin"
            >
              {tr("play_setup_pair_with_pin", undefined, "Pair with the PIN shown on the PS5")}
            </button>
          </div>
          {pairError && <Callout tone="error" title={pairError} />}
        </GuideStep>
      </ol>
    </section>
  );
}

function GuideStep({ n, done, testId, children }: { n: number; done: boolean; testId: string; children: ReactNode }) {
  return (
    <li className="flex gap-3" data-testid={testId} data-done={done ? "yes" : "no"}>
      <span
        className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${
          done
            ? "bg-[color-mix(in_srgb,var(--color-good)_18%,transparent)] text-[var(--color-good)]"
            : "bg-[color-mix(in_srgb,var(--color-accent)_18%,transparent)] text-[var(--color-accent)]"
        }`}
        aria-hidden
      >
        {done ? <Check size={13} /> : n}
      </span>
      <div className="min-w-0 flex-1 space-y-1">{children}</div>
    </li>
  );
}
