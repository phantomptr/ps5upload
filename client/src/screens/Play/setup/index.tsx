import { useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { TvHomeButton } from "../../../layout/TvModeFrame";
import { Check, ChevronDown, ChevronRight, CircleDot, Copy, ExternalLink, MonitorPlay, Play as PlayIcon } from "lucide-react";

import { profileActivate, remoteplayEnable, type RemotePlayReadiness } from "../../../api/ps5";
import { Button, Callout, PageHeader, Toggle } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { writeClipboard } from "../../../lib/clipboard";
import { mgmtAddr, transferAddr } from "../../../lib/addr";
import { openExternalUrl } from "../../../lib/openExternalUrl";
import { humanizePs5Error, isPairPending } from "../../../lib/humanizeError";
import { PairingDeclinedError, pairConsole } from "../../../lib/pairConsole";
import { useAskTurnOnRemotePlay } from "../../../lib/useAskTurnOnRemotePlay";
import { rpUsersOf } from "../../../lib/rpUsers";
import { useConnectionStore } from "../../../state/connection";
import { useTr } from "../../../state/lang";
import { useRosterStore } from "../../../state/roster";
import { usePlaySetupMarks } from "../../../state/playSetup";
import { blockerNames } from "../../../state/rpBlockers";
import { payloadCardLink } from "../../Payloads/payloadTabs";
import { NpSignInSection } from "../../Accounts/NpSignInSection";
import { keptAccountId, keptIdLost, sameAccountId } from "../../Accounts/accountIdMemory";
import { KeptUserGoneNote, LANGUAGE_CAUSE_EN } from "../../Accounts/KeptUserGoneNote";
import { accountInfoLanguageWarning } from "../../Accounts/accountInfoWarning";
import { npBackupTarget, npSignInReadiness } from "../../Accounts/npSignIn";
import { signInCheck } from "../../Accounts/signInCheck";
import { clearSignInMark, knownUids, signInFacts } from "../../Accounts/signInMark";
import { AddUserGuide } from "./AddUserGuide";
import { canGiveId, giveAccountId, giveIdMessage } from "./giveAccountId";
import { PairedUsers } from "./PairedUsers";
import { PinPairForm } from "./PinPairForm";
import { SignInCheckPanel } from "./SignInCheckPanel";
import { SETUP_ORDER, enableKept, settingsOff, userFacts, userWait, type SetupKey, type SetupState } from "./playSetup";
import { usePlaySetup } from "./usePlaySetup";
import { InsecurePageHint } from "../InsecurePageHint";

/** A step-by-step video on getting Remote Play going on a jailbroken PS5 (by Modded Warfare). */
const SETUP_VIDEO_URL = "https://youtu.be/Q5JqpK48Bjc";

/** A step's failure in the app's own words (shown as it is, not read as a console error). */
class SetupStepError extends Error {}

/**
 * Play › Set up: from a fresh console to a picture in the app, one step at a time. Each step
 * the app can read ticks itself (the console is asked again every few seconds); where the app
 * can do the step, its button is right there; the one only the console shows (rest mode) the
 * user ticks. The open step is always the next one to do.
 */
export default function PlaySetupScreen() {
  const tr = useTr();
  const navigate = useNavigate();
  const s = usePlaySetup();
  const homeHidden = usePlaySetupMarks((m) => m.homeHidden);
  const setHomeHidden = usePlaySetupMarks((m) => m.setHomeHidden);
  const [params, setParams] = useSearchParams();
  // The step shown open: the next one to do (null), one the user picked, or none. A link can name
  // one (`?step=signin`, from a stream refused because Remote Play is off).
  const linkedParam = params.get("step");
  const linked = SETUP_ORDER.includes(linkedParam as SetupKey) ? (linkedParam as SetupKey) : null;
  const [opened, setOpened] = useState<SetupKey | "none" | null>(linked);
  // A step just ticked: follow on to the new next one.
  const [seenNext, setSeenNext] = useState(s.next);
  // Pairing with the PIN the PS5 shows: offered under the pair step, opened when pairing fails.
  const [pinPair, setPinPair] = useState(false);
  // Add another PS5 user (#1041): opened from Play ("Stream as another user…") or Paired PS5 users.
  const addUser = params.get("add") === "user";
  const addUserProfile = useRosterStore((st) => st.profiles.find((p) => p.id === s.profileId) ?? null);
  const addUserUsers = useMemo(() => rpUsersOf(addUserProfile), [addUserProfile]);
  const closeAddUser = () =>
    setParams(
      (p) => {
        p.delete("add");
        return p;
      },
      { replace: true },
    );
  if (seenNext !== s.next) {
    setSeenNext(s.next);
    // A PIN being typed keeps its step open: the PS5 shows it for a limited time.
    // So does a step a link named (the first reads of the console move the next step).
    setOpened(pinPair ? "pair" : linked && s.states[linked] !== "ok" ? linked : null);
  }
  const [busy, setBusy] = useState<string | null>(null);
  // `account`: the console refused the pairing as 80108b03, which a user the PS5 removed after
  // an account ID change also ends in (#971), so the account step is offered from there.
  const [error, setError] = useState<{ step: SetupKey; text: string; account?: boolean } | null>(null);
  const open = opened === null ? s.next : opened === "none" ? null : opened;
  const addr = s.host ? mgmtAddr(s.host) : "";

  const { confirm, dialog: confirmDialog } = useConfirm();
  /** The account ID made here just now: shown to write down until it is closed. */
  const [given, setGiven] = useState<{ host: string; user: string; id: string } | null>(null);
  const [idCopied, setIdCopied] = useState(false);
  // Pairing with Remote Play off asks before the PS5's setting is changed.
  const { ask: askTurnOn, dialog: turnOnDialog } = useAskTurnOnRemotePlay();
  const pairNow = () => pairConsole(s.host, s.profileId!, undefined, undefined, askTurnOn);
  /** Whether it went through. */
  const run = async (step: SetupKey, what: string, fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(what);
    setError(null);
    try {
      await fn();
      if (step === "pair") setPinPair(false);
      await s.refresh();
      return true;
    } catch (e) {
      // "No" to turning Remote Play on: nothing changed, nothing failed.
      if (e instanceof PairingDeclinedError) return false;
      // The app's own words go as they are; a console's error is put in words.
      const raw = e instanceof Error ? e.message : String(e);
      const text = e instanceof SetupStepError ? e.message : humanizePs5Error(raw);
      setError({ step, text, account: step === "pair" && !(e instanceof SetupStepError) && isPairPending(raw) });
      if (step === "pair") setPinPair(true);
      return false;
    } finally {
      setBusy(null);
    }
  };
  /** Both Remote Play settings on (whichever is off), then the pairing they are for, in one press;
   *  a console paired already only gets its settings. */
  const turnOnAndPair = async (from: RemotePlayReadiness, pair: boolean) => {
    const on = await run("service", "service", async () => {
      for (const scope of settingsOff(from)) {
        const now = await remoteplayEnable(scope, transferAddr(s.host));
        s.setReadiness(now);
        // The helper answers with what it reads back: a write that did not take is said, not shown
        // as done (#971).
        if (!enableKept(scope, now)) {
          throw new SetupStepError(
            tr(
              "play_setup_service_not_kept",
              undefined,
              "The PS5 did not keep the setting: it still reads as off. Turn on Settings › System › Remote Play › Enable Remote Play on the PS5 itself. If it is greyed out there, the account is not signed in: do step 4 again, restart the PS5, then send the helper again.",
            ),
          );
        }
      }
    });
    if (on && pair) await run("pair", "pair", pairNow);
  };

  const r = s.readiness;
  // A console the app can't reach through the helper (not jailbroken, or the helper not sent):
  // Remote Play itself needs no helper, only the PIN pairing (#921).
  const noHelper = useConnectionStore((c) => c.engineStatus === "up" && c.payloadStatus === "down");
  const showStock = noHelper && !!s.host && !!s.profileId && s.states.pair !== "ok";
  const serviceOff = !!r && r.service_enabled === 0;
  // What the settings are for: not paired yet, the same press goes on to pair.
  const pairToo = !!s.profileId && s.states.pair !== "ok";
  const userWaitNow = userWait(r);
  // The account ID this app set for the signed-in user, when the console no longer has it.
  const idTarget = npBackupTarget(s.info);
  const keptId = idTarget ? keptAccountId(s.host, idTarget.uid) : null;
  const idNow = idTarget ? (s.info?.slots ?? []).find((x) => x.slot === idTarget.slot)?.id : undefined;
  const lostId = s.states.account === "todo" && keptIdLost(keptId, idNow) ? keptId : null;
  // The offline sign-in this app ran here, checked after the restart (#990): what the app can read,
  // and the most likely reason when the PS5 does not show it.
  const npReady = npSignInReadiness(s.info);
  const mark = s.signInMark;
  const check =
    mark && s.signIn.kind !== "gone"
      ? signInCheck({
          mark,
          connected: s.connected,
          phase: s.signIn,
          readiness: npReady,
          targetUid: idTarget?.uid ?? null,
          np: s.np,
        })
      : null;
  const giveTo = !lostId && canGiveId(s.info, idTarget) ? idTarget : null;
  const giveId = async (to: NonNullable<typeof giveTo>) => {
    const ok = await confirm({
      title: tr("play_setup_give_id_title", { user: to.username }, `Give ${to.username} an account ID?`),
      message: giveIdMessage(tr),
      confirmLabel: tr("play_setup_give_id", { user: to.username }, `Give ${to.username} an ID`),
    });
    if (!ok) return;
    await run("account", "account", async () => {
      const got = await giveAccountId(s.host, addr, to);
      if (got.kind === "given") setGiven({ host: s.host, user: to.username, id: got.id });
      if (got.kind === "not_kept") {
        throw new SetupStepError(
          tr(
            "play_setup_account_not_kept",
            { id: got.id },
            `The PS5 did not keep ${got.id}. Send the helper again from Connection and try once more.`,
          ),
        );
      }
    });
  };
  const steps: Record<SetupKey, { title: string; body: string; act?: ReactNode; always?: ReactNode }> = {
    connect: {
      title: tr("play_setup_connect_title", undefined, "Connect to your PS5"),
      body: tr(
        "play_setup_connect_body",
        undefined,
        "Jailbreak the PS5, then let the app send its helper (Connection does it). Everything below is read from the console through it.",
      ),
      act: (
        <Button size="sm" variant="primary" onClick={() => navigate("/connection")}>
          {tr("rp_open_connection", undefined, "Open Connection")}
        </Button>
      ),
    },
    user: {
      title: tr("rpg_user_title", undefined, "Sign in to a user on the PS5"),
      body: tr(
        "rpg_user_body",
        undefined,
        "On the console, pick the user you will play as. Nobody has to stay on screen, but the user must be signed in. If the user has a login passcode, Play asks for it when you press Start.",
      ),
      // What the helper answered, in words and raw: a step that stays open says why (#864).
      act: userWaitNow ? (
        <div className="space-y-1" data-testid="play-setup-user-why">
          <p>
            {userWaitNow.why === "error"
              ? tr(
                  "play_setup_user_why_error",
                  { code: userWaitNow.code },
                  `The PS5 did not say who is signed in: it answered with the code ${userWaitNow.code}. Send the helper again from Connection. If this step stays open, send a bug report from the Bug Report page.`,
                )
              : tr(
                  "play_setup_user_why_none",
                  undefined,
                  "The helper asked the PS5 who is signed in, and it answered: nobody. Choose a user on the console's own screen with its controller. This step checks again every few seconds. If a user is already signed in and this step stays open, send the helper again from Connection, then send a bug report from the Bug Report page.",
                )}
          </p>
          {r && (
            <p className="break-all font-mono text-xs">
              {tr("play_setup_user_seen", { facts: userFacts(r) }, `What the PS5 said: ${userFacts(r)}`)}
            </p>
          )}
        </div>
      ) : undefined,
    },
    account: {
      title: tr("rpg_account_title", undefined, "Give that user an account ID"),
      body: tr(
        "play_setup_account_body2",
        undefined,
        "Play pairs with an account ID. A user linked to PlayStation Network already has one; an offline user needs one. PS5Upload can make it here, or you can set your own in Accounts.",
      ),
      act: (
        <div className="space-y-2">
          {/* The ID this app set for this user is gone (a restart can drop it, #971): the same
              one back in one press, read back after. */}
          {lostId && idTarget && (
            <Callout tone="warn" title={tr("play_setup_account_lost_title", undefined, "The account ID is gone")}>
              <div className="space-y-2" data-testid="play-setup-account-lost">
                <p>
                  {tr(
                    "play_setup_account_lost_body",
                    { id: lostId.id, user: idTarget.username },
                    `This app set account ID ${lostId.id} for ${idTarget.username}, and the PS5 no longer has it (a restart can drop it). Put the same ID back: saves made under it are tied to it. Then pair again if Play asks.`,
                  )}
                </p>
                <p data-testid="play-setup-account-lost-language">
                  {tr("profile.accountId.language_cause", undefined, LANGUAGE_CAUSE_EN)}
                </p>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy === "account"}
                  disabled={busy !== null}
                  onClick={() =>
                    void run("account", "account", async () => {
                      const r = await profileActivate(idTarget.slot, lostId.id, addr, idTarget.uid);
                      if (!sameAccountId(r.id, lostId.id)) {
                        throw new SetupStepError(
                          tr(
                            "play_setup_account_not_kept",
                            { id: lostId.id },
                            `The PS5 did not keep ${lostId.id}. Send the helper again from Connection and try once more.`,
                          ),
                        );
                      }
                    })
                  }
                  data-testid="play-setup-account-reapply"
                >
                  {tr("play_setup_account_reapply", { id: lostId.id }, `Put ${lostId.id} back`)}
                </Button>
              </div>
            </Callout>
          )}
          <p className="text-xs" data-testid="play-setup-account-region-language">
            {accountInfoLanguageWarning(tr)}
          </p>
          {giveTo ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button
                size="sm"
                variant="primary"
                loading={busy === "account"}
                disabled={busy !== null}
                onClick={() => void giveId(giveTo)}
                data-testid="play-setup-give-id"
              >
                {tr("play_setup_give_id", { user: giveTo.username }, `Give ${giveTo.username} an ID`)}
              </Button>
              <button
                type="button"
                className="text-xs font-medium text-[var(--color-accent)] hover:underline"
                onClick={() => navigate("/accounts")}
                data-testid="play-setup-own-id"
              >
                {tr("play_setup_own_id", undefined, "Use my own ID")}
              </button>
            </div>
          ) : (
            <Button size="sm" variant="primary" onClick={() => navigate("/accounts")}>
              {tr("remotePlay_show_accounts", undefined, "Show accounts")}
            </Button>
          )}
        </div>
      ),
    },
    signin: {
      title: tr("rpg_signin_title", undefined, "Sign the account in to PlayStation Network (offline)"),
      body: tr(
        "play_setup_signin_body",
        undefined,
        "The PS5 only lets a signed-in account stream. Run the offline sign-in here (nothing is sent to Sony), then restart the PS5 and send the helper again: this step ticks by itself once the console is back.",
      ),
      act:
        s.connected && addr ? (
          <div className="space-y-2">
            <p className="text-xs" data-testid="play-setup-signin-restart">
              {tr(
                "play_setup_signin_after_restart",
                undefined,
                "After the restart, check step 3 again: if the account ID is gone, it offers to put the same one back. Run the sign-in again only if this step is still open after that.",
              )}
            </p>
            {/* The sign-in changes the account's information too: same rule as step 3 (#971). */}
            <p className="text-xs" data-testid="play-setup-signin-region-language">
              {accountInfoLanguageWarning(tr)}
            </p>
            <NpSignInSection addr={addr} info={s.info} onChanged={() => void s.refresh()} />
            <p className="break-all font-mono text-xs" data-testid="play-setup-signin-facts">
              {tr(
                "play_setup_user_seen",
                { facts: signInFacts(s.np, r) },
                `What the PS5 said: ${signInFacts(s.np, r)}`,
              )}
            </p>
          </div>
        ) : undefined,
    },
    service: {
      title: tr("rpg_service_title", undefined, "Turn Remote Play on"),
      body: tr(
        "rpg_service_body",
        undefined,
        "Settings › System › Remote Play › Enable Remote Play. The app can switch it on for you, and on firmware 10.00 and later also allow it for this user. If Start then says Remote Play is switched off, turn it on in the PS5's own Settings: the console's switch is the one that counts.",
      ),
      act: r && settingsOff(r).length > 0 ? (
        <Button
          size="sm"
          variant="primary"
          loading={busy === "service"}
          disabled={busy !== null}
          onClick={() => void turnOnAndPair(r, pairToo)}
          data-testid="play-setup-turn-on"
        >
          {pairToo
            ? tr("rp_turn_on_ask_yes", undefined, "Turn on and pair")
            : serviceOff
              ? tr("remotePlay_turn_on", undefined, "Turn on")
              : tr("remotePlay_allow_user", undefined, "Allow")}
        </Button>
      ) : undefined,
      // The app writes the setting; the console's own switch is what counts, and it stays greyed
      // out for an account that is not signed in, whatever the setting says (#971).
      always: (
        <p className="text-xs" data-testid="play-setup-service-grey">
          {tr(
            "play_setup_service_greyed",
            undefined,
            "On the PS5, Settings › System › Remote Play must show Enable Remote Play switched on. If it is greyed out or will not switch on, the account is not signed in yet: go back to step 4, run the offline sign-in, restart the PS5 and send the helper again. Then come back here.",
          )}
        </p>
      ),
    },
    rest: {
      title: tr("rpg_rest_title", undefined, "Let the PS5 be woken from rest mode"),
      body: tr(
        "rpg_rest_body",
        undefined,
        "Settings › System › Power Saving › Features Available in Rest Mode: turn on Stay Connected to the Internet and Enable Turning On PS5 from Network. Without them, a console in rest mode cannot be woken and its network sleeps after a few seconds. Only the console can show these.",
      ) +
        " " +
        tr(
          "play_setup_rest_optional",
          undefined,
          "Optional: only needed to start Play while the PS5 is in rest mode. If you turn the console on yourself, skip this step.",
        ),
      act:
        s.states.rest === "ok" ? (
          <Button size="sm" variant="ghost" onClick={() => s.setRestDone(false)}>
            {tr("play_setup_rest_undo", undefined, "Not done yet")}
          </Button>
        ) : (
          <Button size="sm" variant="primary" onClick={() => s.setRestDone(true)} data-testid="play-setup-rest-done">
            {tr("play_setup_rest_done", undefined, "I've turned these on")}
          </Button>
        ),
    },
    pair: {
      title: tr("rpg_pair_title", undefined, "Pair this app with the console"),
      body: tr(
        "play_setup_pair_body",
        undefined,
        "One press registers this app with the PS5 (like pairing the PS Remote Play app) and keeps its keys on this device. Streaming, waking and signing in all use them; pair again after resetting the console or changing the user.",
      ),
      act: s.profileId ? (
        <Button
          size="sm"
          variant="primary"
          loading={busy === "pair"}
          disabled={busy !== null || !s.connected}
          onClick={() => void run("pair", "pair", pairNow)}
          data-testid="play-setup-pair"
        >
          {tr("play_setup_pair", undefined, "Pair")}
        </Button>
      ) : undefined,
      // Needs no helper, so it is there whatever the steps above say.
      always: s.profileId ? (
        <div className="space-y-2">
          {s.stalePairing && (
            <p className="text-xs text-[var(--color-warn)]" data-testid="play-setup-pair-stale">
              {tr(
                "play_setup_pair_stale",
                undefined,
                "This PS5 doesn't recognise the saved pairing any more. Press Pair to pair again.",
              )}
            </p>
          )}
          <PairedUsers profileId={s.profileId} readiness={s.readiness} info={s.info} />
          {/* The refusal's text names a user the PS5 removed after an ID change (#971): the step
              where that shows, one press away. */}
          {error?.step === "pair" && error.account && (
            <button
              type="button"
              className="block text-xs font-medium text-[var(--color-accent)] hover:underline"
              onClick={() => setOpened("account")}
              data-testid="play-setup-pair-open-account"
            >
              {tr("play_setup_pair_check_account", undefined, "Open the account ID step")}
            </button>
          )}
          {error?.step === "pair" && (
            <p className="text-xs" data-testid="play-setup-pair-fallback">
              {tr(
                "play_setup_pair_failed_try_pin",
                undefined,
                "Automatic pairing did not work on this console. Pair with the PIN shown on the PS5 instead:",
              )}
            </p>
          )}
          <button
            type="button"
            className="text-xs font-medium text-[var(--color-accent)] hover:underline"
            aria-expanded={pinPair}
            onClick={() => setPinPair((v) => !v)}
            data-testid="play-setup-pin-pair"
          >
            {tr("play_setup_pair_with_pin", undefined, "Pair with the PIN shown on the PS5")}
          </button>
          {pinPair && (
            <PinPairForm
              host={s.host}
              profileId={s.profileId}
              accountIdB64={r?.account_id_b64 ?? null}
              onPaired={() => {
                setError(null);
                setPinPair(false);
                void s.refresh();
              }}
            />
          )}
        </div>
      ) : undefined,
    },
    blockers: {
      title: tr("play_setup_blockers_title", undefined, "No payload blocks Remote Play"),
      body: s.blockers?.length
        ? tr(
            "play_setup_blockers_body_on",
            { name: blockerNames(s.blockers) },
            `${blockerNames(s.blockers)} is on, and it blocks Remote Play's picture. Play offers to pause it each time you start, or turn it off on its card in Payloads. This step ticks by itself when it is off.`,
          )
        : tr(
            "play_setup_blockers_body",
            undefined,
            "Some payloads turn off the console's video encoder, which Remote Play needs: Hush does. This step ticks when none of them is on.",
          ),
      act: s.blockers?.length ? (
        <Button size="sm" variant="primary" onClick={() => navigate(payloadCardLink(s.blockers![0]))} data-testid="play-setup-blockers-open">
          {tr("rp_blocker_open_card", { name: blockerNames(s.blockers) }, `Open ${blockerNames(s.blockers)}`)}
        </Button>
      ) : undefined,
    },
    play: {
      title: tr("play_setup_play_title", undefined, "Play"),
      body: tr(
        "play_setup_play_body",
        undefined,
        "Open Play and press Start: the app wakes the console if it is resting, signs in, and streams. This step ticks with the first picture.",
      ),
      act: (
        <Button size="sm" variant="primary" leftIcon={<PlayIcon size={14} />} onClick={() => navigate("/play")}>
          {tr("play_setup_start", undefined, "Start playing")}
        </Button>
      ),
    },
  };

  const { done, total } = s.progress;
  return (
    <div className="app-page space-y-4">
      {turnOnDialog}
      {confirmDialog}
      <PageHeader
        icon={MonitorPlay}
        title={tr("play_setup_title", undefined, "Set up Play")}
        description={tr(
          "play_setup_description",
          undefined,
          "Play streams your PS5 into this app over Remote Play. These steps get a console there once; each one ticks by itself when it's done.",
        )}
        right={<TvHomeButton />}
      />
      {/* Before anyone pairs a console: on plain http the browser hides controllers from the page
          and keeps its best video path for secure pages (the stream still plays, the simpler way). */}
      <InsecurePageHint />
      <div className="surface-panel space-y-4 p-5" data-testid="play-setup">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-sm">
            <span className="font-medium">
              {s.next === null
                ? tr("play_setup_all_done", undefined, "Play is ready")
                : tr("play_setup_progress", { done, total }, `${done} of ${total} done`)}
            </span>
            {s.next === null && (
              <Button size="sm" variant="primary" leftIcon={<PlayIcon size={14} />} onClick={() => navigate("/play")}>
                {tr("play_title", undefined, "Play")}
              </Button>
            )}
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-3)]" aria-hidden>
            <div
              className="h-full rounded-full bg-[var(--color-good)] transition-[width] duration-500"
              style={{ width: `${(done / total) * 100}%` }}
            />
          </div>
        </div>
        {/* The console side (jailbreak, kernel patcher, sign-in payload) is set up outside the app. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-[var(--color-muted)]" data-testid="play-setup-video">
          <span>
            {tr(
              "play_setup_video_note",
              undefined,
              "Play needs the PS5's own Remote Play working first. Setting up the console (the jailbreak, the kernel patcher and the sign-in payload) isn't part of PS5Upload; this video walks through it step by step.",
            )}
          </span>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<ExternalLink size={14} />}
            onClick={() => void openExternalUrl(SETUP_VIDEO_URL)}
            data-testid="play-setup-video-link"
          >
            {tr("play_setup_video_link", undefined, "Watch the setup video")}
          </Button>
        </div>
        {showStock && (
          <Callout
            tone="info"
            title={tr("play_setup_stock_title", undefined, "PS5 not jailbroken? Remote Play still works")}
          >
            <div className="space-y-2" data-testid="play-setup-stock">
              <p>
                {tr(
                  "play_setup_stock_body",
                  undefined,
                  "On a PS5 signed in to PSN, turn on Settings › System › Remote Play › Enable Remote Play, then pair with the PIN it shows under Link Device. The steps below that need the helper can stay open. Play Room, starting a game from here and the console's own checks need a jailbroken PS5 with the helper.",
                )}
              </p>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setOpened("pair");
                  setPinPair(true);
                }}
                data-testid="play-setup-stock-pin"
              >
                {tr("play_setup_pair_with_pin", undefined, "Pair with the PIN shown on the PS5")}
              </Button>
            </div>
          </Callout>
        )}
        {/* The user the offline sign-in was run for is not on the PS5 any more: the steps below
            now read another user, which looked like the app forgetting everything (#971). */}
        {s.signIn.kind === "gone" && (
          <Callout
            tone="warn"
            title={tr(
              "play_setup_user_gone_title",
              { user: s.signIn.mark.name },
              `${s.signIn.mark.name} is no longer on the PS5`,
            )}
          >
            <div className="space-y-2" data-testid="play-setup-user-gone">
              <p>
                {tr(
                  "play_setup_user_gone_body",
                  { user: s.signIn.mark.name },
                  `This app ran the offline sign-in for ${s.signIn.mark.name}, and since the PS5 restarted, that user is gone from it. The steps below now read the user that is signed in on the PS5. Creating ${s.signIn.mark.name} again and repeating the steps is likely to end the same way.`,
                )}
              </p>
              <p>
                {s.signIn.mark.slot > 1
                  ? tr(
                      "play_setup_user_gone_other_slot",
                      { user: s.signIn.mark.name, slot: s.signIn.mark.slot },
                      `${s.signIn.mark.name} was account ${s.signIn.mark.slot}, not the PS5's first account, and the sign-in tool also writes onto account 1. Play as the PS5's first user instead: sign in to it on the PS5, then do steps 3 and 4 for it and restart.`,
                    )
                  : tr(
                      "play_setup_user_gone_first_slot",
                      undefined,
                      "Please save a report on the Bug Report page before trying again: it carries what the PS5 held for each user, which is what we need to see why.",
                    )}
              </p>
              <p data-testid="play-setup-user-gone-language">
                {tr("profile.accountId.language_cause", undefined, LANGUAGE_CAUSE_EN)}
              </p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  clearSignInMark(s.host);
                  void s.refresh();
                }}
                data-testid="play-setup-user-gone-ok"
              >
                {tr("play_setup_user_gone_ok", undefined, "OK, set up the user that is there")}
              </Button>
            </div>
          </Callout>
        )}
        {mark && check && (
          <SignInCheckPanel
            check={check}
            mark={mark}
            now={npReady.kind === "loading" || npReady.kind === "no_user" ? "" : npReady.username}
            onOpen={(k) => setOpened(k)}
          />
        )}
        {addUser && s.profileId && (
          <AddUserGuide
            users={addUserUsers}
            readiness={s.connected ? r : null}
            connected={s.connected}
            userReady={(["user", "account", "signin", "service"] as const).every((k) => s.states[k] === "ok")}
            pairing={busy === "pair"}
            pairError={error?.step === "pair" ? error.text : null}
            onPair={() => void run("pair", "pair", pairNow)}
            onPin={() => {
              setOpened("pair");
              setPinPair(true);
            }}
            onClose={closeAddUser}
          />
        )}
        {/* A user this app set an account ID for is gone, and no sign-in run says so above. */}
        {s.connected && s.signIn.kind !== "gone" && (
          <KeptUserGoneNote host={s.host} knownUids={knownUids(r, s.info)} />
        )}
        {given && given.host === s.host && (
          <Callout
            tone="success"
            title={tr("play_setup_given", { user: given.user, id: given.id }, `${given.user}'s account ID is ${given.id}`)}
            onDismiss={() => setGiven(null)}
            action={
              <Button
                size="sm"
                variant="secondary"
                leftIcon={idCopied ? <Check size={14} /> : <Copy size={14} />}
                onClick={() =>
                  void writeClipboard(given.id).then((ok) => {
                    if (!ok) return;
                    setIdCopied(true);
                    window.setTimeout(() => setIdCopied(false), 1500);
                  })
                }
                data-testid="play-setup-given-copy"
              >
                {idCopied ? tr("pt_copied", undefined, "Copied") : tr("copy", undefined, "Copy")}
              </Button>
            }
          >
            <span data-testid="play-setup-given">
              {tr("play_setup_given_body", undefined, "Write it down: saves made from now on are tied to it. This device remembers it too, and can put the same one back if a restart drops it.")}
            </span>
          </Callout>
        )}
        <ol className="space-y-2">
          {SETUP_ORDER.map((key, i) => {
            const st = s.states[key];
            const isOpen = open === key;
            const step = steps[key];
            return (
              <li
                key={key}
                className={`rounded-xl border p-3 transition-colors ${
                  isOpen ? "border-[var(--color-accent)]" : "border-[var(--color-border)]"
                }`}
                data-step={key}
                data-state={st}
              >
                <button
                  type="button"
                  className="flex w-full items-center gap-3 text-start"
                  aria-expanded={isOpen}
                  onClick={() => setOpened(isOpen ? "none" : key)}
                >
                  <StepMark state={st} n={i + 1} />
                  <span className={`min-w-0 flex-1 text-sm ${st === "todo" || st === "manual" ? "font-medium" : ""}`}>
                    {step.title}
                  </span>
                  <StateText state={st} tr={tr} />
                  {isOpen ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
                </button>
                {isOpen && (
                  <div className="mt-2 space-y-3 ps-9 text-sm text-[var(--color-muted)]">
                    <p>{step.body}</p>
                    {st !== "wait" && step.act}
                    {/* A read that failed is not "do the steps above": they may all be done. */}
                    {st === "wait" && s.readError && !s.readiness && (
                      <Callout
                        tone="warn"
                        title={tr("play_setup_read_failed", undefined, "Couldn't read the PS5's settings. Trying again…")}
                      >
                        <span className="break-all text-xs">{humanizePs5Error(s.readError)}</span>
                      </Callout>
                    )}
                    {st === "wait" && !(s.readError && !s.readiness) && (
                      <p className="text-xs">
                        {tr("play_setup_wait", undefined, "Do the steps above first; this one opens when they're done.")}
                      </p>
                    )}
                    {error?.step === key && <Callout tone="error" title={error.text} />}
                    {step.always}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "play_setup_other_apps",
            undefined,
            "Want Sony's PS Remote Play app instead? Accounts › Remote Play makes the PIN it asks for.",
          )}
        </p>
        <Toggle
          checked={!homeHidden}
          onChange={(on) => setHomeHidden(!on)}
          label={tr("play_home_show", undefined, "Show Play on Home")}
        />
      </div>
    </div>
  );
}

function StepMark({ state, n }: { state: SetupState; n: number }) {
  const tone =
    state === "ok"
      ? "bg-[color-mix(in_srgb,var(--color-good)_18%,transparent)] text-[var(--color-good)]"
      : state === "todo" || state === "manual"
        ? "bg-[color-mix(in_srgb,var(--color-accent)_18%,transparent)] text-[var(--color-accent)]"
        : "bg-[var(--color-surface-3)] text-[var(--color-muted)]";
  return (
    <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${tone}`} aria-hidden>
      {state === "ok" ? <Check size={13} /> : n}
    </span>
  );
}

function StateText({ state, tr }: { state: SetupState; tr: ReturnType<typeof useTr> }) {
  const text =
    state === "ok"
      ? tr("play_setup_state_done", undefined, "Done")
      : state === "todo"
        ? tr("play_setup_state_todo", undefined, "To do")
        : state === "manual"
          ? tr("rpg_on_console", undefined, "check on the console")
          : state === "optional"
            ? tr("play_setup_state_optional", undefined, "Optional")
            : tr("play_setup_state_wait", undefined, "Waiting");
  return (
    <span className="flex shrink-0 items-center gap-1 text-xs text-[var(--color-muted)]">
      {state === "manual" && <CircleDot size={10} aria-hidden />}
      {text}
    </span>
  );
}
