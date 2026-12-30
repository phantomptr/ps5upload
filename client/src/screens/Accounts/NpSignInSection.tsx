import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { Check, Circle, ExternalLink, FileUp, KeyRound, LogIn, Undo2 } from "lucide-react";

import {
  klogChunk,
  profileNpBackup,
  profileNpRestore,
  profileNpState,
  remoteplayReadiness,
  sendPayloadChecked,
  type NpState,
  type ProfileInfo,
} from "../../api/ps5";
import { payloadSendRefusalText } from "../../lib/payloadSendRefusal";
import { Button, Card, ErrorCard, SuccessCard } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { hostOf, transferAddr } from "../../lib/addr";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { usePayloadCopy } from "../../lib/payloadCopy";
import { isTauriEnv } from "../../lib/tauriEnv";
import { useTr } from "../../state/lang";
import { log } from "../../state/logs";
import {
  NP_FAKE_SIGNIN_ID,
  NP_FAKE_SIGNIN_RELEASES,
  npBackupTarget,
  npSignInReadiness,
  npStateReader,
  npUndo,
} from "./npSignIn";
import { humanizeCaught } from "../../lib/humanizeError";
import { clearSignInMark, keepSignInMark, npSignedIn, signInFacts } from "./signInMark";
import {
  fetchNpFakeSignin,
  npBuildHere,
  npFetchErrorText,
  signInCopy,
  type NpBuild,
  type SignInCopy,
} from "./npFetch";
import { crashWords, newPayloadCrash } from "./payloadCrash";
import { npSignInConfirmMessage } from "./accountInfoWarning";

/** How long np-fake-signin's files and settings are waited for after it is sent, and how often
 *  the console is asked: it writes them within a second or two of starting. */
const READ_BACK_TRIES = 6;
const READ_BACK_EVERY_MS = 1500;
/** The most the helper hands out of the console's kernel log in one read. */
const KLOG_READ_BYTES = 64 * 1024;

/** "Sign in to PlayStation Network (offline)": earthonion's np-fake-signin, run from here.
 *
 *  The app does not carry its own copy (the project ships no license that would allow it). Sign in
 *  gets the newest PS5 build from the project's releases on the press, as one of the user's own
 *  payload sources (npFetch.ts), and shows its version; "Use a file instead…" sends a file the user
 *  picks. It is sent after checking the one thing the payload checks itself, an activated account
 *  for the signed-in user. */
export function NpSignInSection({
  addr,
  info,
  onChanged,
}: {
  addr: string;
  info: ProfileInfo | null;
  /** A sign-in was run or undone: the screen around this may read the console again. */
  onChanged?: () => void;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const readiness = npSignInReadiness(info);
  const desktop = isTauriEnv();
  // np-fake-signin can leave a console asking to "Temporarily Disable PS5 Console
  // Restrictions" before games open (a Discord report; upstream issue #1), and its own undo
  // (Sign out) can be greyed out. So the helper keeps a copy of everything it overwrites
  // before it runs, and Undo puts that copy back.
  const target = npBackupTarget(info);
  // np-fake-signin writes its sign-in settings onto account 1 as well, whatever account the
  // user is in. On the one console this was reported from (#971), a user in account 2 was gone
  // from the PS5 at the restart after each run, while the same console's first user stayed.
  const otherSlot = readiness.kind === "ready" && readiness.slot > 1 ? readiness.slot : 0;
  const firstName = otherSlot ? ((info?.slots ?? []).find((x) => x.slot === 1)?.name ?? "").trim() : "";
  const slotWarn = otherSlot
    ? tr(
        "profile.np.slot_warn",
        { user: readiness.kind === "ready" ? readiness.username : "", slot: otherSlot, first: firstName || "1" },
        "{user} is account {slot}, not this PS5's first account. The sign-in tool also writes its settings onto account 1 ({first}), and on a PS5 where this was tried, {user} was gone after the restart. Safer: play as the PS5's first user and set that one up instead. A copy of both accounts' settings is kept first, so Undo sign-in puts them back.",
      )
    : null;
  // "Use a file instead…": a file the user picks (the PS5 build they downloaded themselves).
  const { choose } = usePayloadCopy(NP_FAKE_SIGNIN_ID, {
    title: tr("profile.np.pick_title", undefined, "Choose the np-fake-signin file"),
    filters: [
      { name: "Payload", extensions: ["elf", "bin"] },
      { name: "All files", extensions: ["*"] },
    ],
  });
  // The copy of np-fake-signin already on this computer, for its version (read with no network).
  const [build, setBuild] = useState<NpBuild | null>(null);
  useEffect(() => {
    let live = true;
    void npBuildHere().then((b) => live && setBuild(b));
    return () => {
      live = false;
    };
  }, []);
  const [npState, setNpState] = useState<NpState | null>(null);
  // Only the newest read is shown: a slow answer for the console or user shown before must not
  // overwrite the one now in front (switching quickly, or the read-back after a sign-in).
  const npReader = useMemo(() => npStateReader(profileNpState, setNpState), []);
  const refreshNpState = useCallback(
    () => npReader.refresh(target ? { slot: target.slot, uid: target.uid } : null, addr),
    [npReader, addr, target?.slot, target?.uid], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => {
    void refreshNpState();
  }, [refreshNpState]);
  const undo = npUndo(npState);

  async function undoSignIn() {
    if (!target) return;
    const ok = await confirm({
      title: tr(
        "profile.np.undo_confirm_title",
        undefined,
        "Undo the sign-in?",
      ),
      message: tr(
        "profile.np.undo_confirm_body",
        { user: target.username },
        "Puts {user}'s settings and files back as they were before np-fake-signin ran. Restart the PS5 afterwards. Features that need a signed-in account, Remote Play among them, may stop opening until you sign in again.",
      ),
      confirmLabel: tr("profile.np.undo", undefined, "Undo sign-in"),
    });
    if (!ok) return;
    setError(null);
    setDone(null);
    setBusy(tr("profile.np.undoing", undefined, "Putting the settings back…"));
    try {
      const r = await profileNpRestore(target.uid, addr);
      setDone(
        tr(
          "profile.np.undone",
          { count: r.written },
          "Put back ({count} settings and files). Restart the PS5 to finish.",
        ),
      );
      clearSignInMark(hostOf(addr));
      log.info("np-signin", `undo: ${r.written} settings and files put back for uid 0x${(target.uid >>> 0).toString(16)}`);
      await refreshNpState();
      onChanged?.();
    } catch (e) {
      setError(humanizeCaught(e));
    } finally {
      setBusy(null);
    }
  }

  /** What np-fake-signin left for the account, asked until its online ID and auth file are both
   *  there or the tries run out. The last answer either way; null when it can't be read.
   *  `eachTry` runs after every ask that did not find the sign-in. */
  async function readBackSignIn(
    slot: number,
    uid: number,
    eachTry?: () => Promise<void>,
  ): Promise<NpState | null> {
    let last: NpState | null = null;
    for (let i = 0; i < READ_BACK_TRIES; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, READ_BACK_EVERY_MS));
      last = await profileNpState(slot, uid, addr).catch(() => last);
      if (npSignedIn(last)) break;
      await eachTry?.();
    }
    return last;
  }

  /** The console's kernel log since it was last read ("" when it can't be read). */
  const readKlog = () => klogChunk(addr, KLOG_READ_BYTES).catch(() => "");

  /** `project`: the newest PS5 build from np-fake-signin's project (the default). `file`: a file
   *  the user picks. */
  async function signIn(from: "project" | "file") {
    if (readiness.kind !== "ready") return;
    setError(null);
    setDone(null);
    let picked: SignInCopy | null;
    if (from === "project") {
      setBusy(tr("profile.np.getting", undefined, "Getting np-fake-signin from its project page…"));
    }
    try {
      picked = await signInCopy(from, {
        fetch: fetchNpFakeSignin,
        pick: async () => (await choose())?.path ?? null,
      });
    } catch (e) {
      setError(from === "project" ? npFetchErrorText(tr, e, desktop) : humanizeCaught(e));
      return;
    } finally {
      setBusy(null);
    }
    if (!picked) return;
    const file = picked.path;
    const sent = picked.build;
    if (sent) setBuild(sent);
    const buildLine = sent
      ? [
          tr(
            "profile.np.confirm_build",
            { version: sent.tag || "?", sha: sent.sha256.slice(0, 16) },
            "Sends np-fake-signin {version} (PS5 build, SHA-256 {sha}…), from its project page.",
          ),
          sent.stale
            ? tr(
                "profile.np.stale",
                undefined,
                "Its project page could not be reached just now, so the copy already on this computer is sent.",
              )
            : null,
        ]
          .filter(Boolean)
          .join(" ")
      : null;
    const ok = await confirm({
      title: tr("profile.np.confirm_title", undefined, "Sign this account in?"),
      // #971: the sign-in writes the account's PSN settings, which is changing account
      // information, so the region-lock language warning goes here too.
      message: npSignInConfirmMessage(tr, { user: readiness.username, slotWarn, build: buildLine }),
      confirmLabel: tr("profile.np.sign_in", undefined, "Sign in"),
    });
    if (!ok) return;
    setError(null);
    setDone(null);
    try {
      // The copy comes first: without it there is no way back, so no copy, no sign-in.
      setBusy(
        tr(
          "profile.np.backing_up",
          undefined,
          "Keeping a copy of the account's current settings on the PS5…",
        ),
      );
      try {
        // The same account and slot Undo and the state check use: the foreground uid often
        // reads 0 on 13.60, and npBackupTarget falls back to the only local user then.
        if (!target) throw new Error("np_backup_no_account");
        await profileNpBackup(target.slot, target.uid, addr);
      } catch (e) {
        const wrapped = new Error(
          tr(
            "profile.np.backup_failed",
            { error: humanizeCaught(e) },
            "The PS5 could not keep a copy of the account's settings, so np-fake-signin was not run. Replace the helper with this app's version and try again. ({error})",
          ),
        );
        // The target is ES2020, so `cause` is assigned, not passed to the constructor.
        (wrapped as Error & { cause?: unknown }).cause = e;
        throw wrapped;
      }
      // When the console booted, before the run: the sign-in is only in use after a restart,
      // and Play's checklist tells one by this changing.
      const before = await remoteplayReadiness(transferAddr(hostOf(addr))).catch(() => null);
      // The console's kernel log as it is now: a crash of the payload is told by what is new
      // in it after the send (#990).
      const klogBefore = await readKlog();
      setBusy(tr("profile.np.sending", undefined, "Sending it to the PS5…"));
      await sendPayloadChecked(hostOf(addr), file);
      // Sent is not run: read back what it leaves. One that stopped on the console (its own
      // check failed, or this firmware) must not look like a sign-in done (#990). The kernel log
      // is read on every try: it is a small ring that other lines push the crash out of.
      let klogAfter = "";
      const readToken = npReader.begin();
      const after = await readBackSignIn(target.slot, target.uid, async () => {
        klogAfter += await readKlog();
      });
      const facts = signInFacts(after, before);
      // Not when another console or user was chosen meanwhile: theirs is shown now.
      npReader.applyIfCurrent(readToken, after);
      if (after && !npSignedIn(after)) {
        const crash = newPayloadCrash(klogBefore, klogAfter);
        if (crash) {
          const what = crashWords(crash);
          log.warn("np-signin", `the payload crashed on the console (${what}); ${facts}`);
          setError(
            tr(
              "profile.np.payload_crashed",
              { what },
              "The sign-in payload (np-fake-signin) crashed on this PS5 ({what}), so nothing was signed in. Make sure the file is the latest PS5 build from its project page (not the PS4 build or an older copy), then restart the PS5, run your jailbreak and try again. If it crashes again, save a report on the Bug Report page.",
            ),
          );
          onChanged?.();
          return;
        }
        log.warn("np-signin", `sent, but its sign-in data is not on the console: ${facts}`);
        setError(
          tr(
            "profile.np.sent_unverified",
            { user: target.username, facts },
            "np-fake-signin was sent, but its sign-in data did not appear on the PS5 ({facts}). It may have stopped: look for its message on the PS5's screen, make sure {user} is the user signed in there, and try once more. If it is the same again, save a report on the Bug Report page.",
          ),
        );
        onChanged?.();
        return;
      }
      log.info("np-signin", `ran for slot ${target.slot} (${sent ? `np-fake-signin ${sent.tag}` : "a picked file"}): ${facts}`);
      keepSignInMark(hostOf(addr), {
        uid: target.uid,
        slot: target.slot,
        name: target.username,
        bootSec: before?.boot_time_sec && before.boot_time_sec > 0 ? before.boot_time_sec : null,
        version: sent ? sent.tag : null,
        from,
      });
      setDone(
        after
          ? tr(
              "profile.np.sent_verified",
              undefined,
              "np-fake-signin ran, and its sign-in data is on the PS5 (read back). Restart the PS5 now: the PS5 only uses it after a restart. Then run your jailbreak and send the helper again.",
            )
          : tr(
              "profile.np.sent_file",
              undefined,
              "np-fake-signin ran on the PS5. Restart the PS5 to finish; the account then shows as signed in, and Settings > System > Remote Play can be turned on.",
            ),
      );
      onChanged?.();
    } catch (e) {
      setError(payloadSendRefusalText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      {dialog}
      <div
        className="mb-1 flex items-center gap-2"
        data-testid="profile-np-signin"
      >
        <KeyRound size={16} className="text-[var(--color-accent)]" />
        <h2 className="text-sm font-semibold">
          {tr(
            "profile.np.title",
            undefined,
            "Sign in to PlayStation Network (offline)",
          )}
        </h2>
      </div>
      <p className="mb-3 text-xs text-[var(--color-muted)]">
        {tr(
          "profile.np.body_get",
          undefined,
          "Makes the PS5 treat the signed-in account as signed in to PlayStation Network, without contacting Sony. The PS5 only offers Remote Play to a signed-in account. It uses np-fake-signin by earthonion: Sign in gets its newest PS5 build from the project page, shows the version and sends it. The copy is kept under Payloads › Your payload sources.",
        )}
      </p>
      {/* The order np-fake-signin needs (its README): an activated account for the user in front,
          the run, then a restart. The first ones tick from what the console says. */}
      <ol className="mb-3 space-y-1 text-xs text-[var(--color-muted)]" data-testid="profile-np-checklist">
        <CheckItem n={1} ok={readiness.kind !== "loading" && readiness.kind !== "no_user"}>
          {tr("profile.np.list_user", undefined, "A user is signed in on the PS5: the one you will play as.")}
        </CheckItem>
        <CheckItem n={2} ok={readiness.kind === "ready"}>
          {tr(
            "profile.np.list_account",
            undefined,
            "Its account has an account ID and the same name as the user (offline activation under Accounts).",
          )}
        </CheckItem>
        <CheckItem n={3} ok={npSignedIn(npState)}>
          {tr("profile.np.list_run", undefined, "Press Sign in. np-fake-signin runs once on the PS5 and exits.")}
        </CheckItem>
        <CheckItem n={4} ok={false}>
          {tr(
            "profile.np.list_restart",
            undefined,
            "Restart the PS5 (a full restart, not rest mode), run your jailbreak, then send the helper again.",
          )}
        </CheckItem>
        <CheckItem n={5} ok={false}>
          {tr(
            "profile.np.list_check",
            undefined,
            "Play › Set up then checks by itself that the PS5 shows the account as signed in, and says what to fix if not.",
          )}
        </CheckItem>
      </ol>

      <div
        className={`mb-3 rounded-[var(--radius-field)] border px-3 py-2 text-xs ${
          readiness.kind === "ready"
            ? "border-[var(--color-good)]/40"
            : "border-[var(--color-warn)]/40"
        }`}
      >
        {readiness.kind === "loading" &&
          tr("profile.np.state_loading", undefined, "Reading the account…")}
        {readiness.kind === "no_user" &&
          tr(
            "profile.np.state_no_user",
            undefined,
            "No user is signed in on the PS5. Sign in to the profile you want, then come back.",
          )}
        {readiness.kind === "no_slot" &&
          tr(
            "profile.np.state_no_slot",
            { user: readiness.username },
            "No account above is named {user}, so np-fake-signin would stop. Give the account the same name as the signed-in user, or activate one for it.",
          )}
        {readiness.kind === "not_activated" &&
          tr(
            "profile.np.state_not_activated",
            { user: readiness.username, slot: readiness.slot },
            "{user} (account {slot}) has no account id yet. Activate it under Accounts above first.",
          )}
        {readiness.kind === "ready" &&
          tr(
            "profile.np.state_ready",
            { user: readiness.username, slot: readiness.slot },
            "Ready: {user} (account {slot}) is activated.",
          )}
      </div>

      {slotWarn && (
        <div
          className="mb-3 rounded-[var(--radius-field)] border border-[var(--color-warn)]/40 px-3 py-2 text-xs"
          data-testid="profile-np-slot-warn"
        >
          {slotWarn}
        </div>
      )}

      {undo === "no_backup" && (
        <div
          className="mb-3 rounded-[var(--radius-field)] border border-[var(--color-warn)]/40 px-3 py-2 text-xs"
          data-testid="profile-np-no-backup"
        >
          {tr(
            "profile.np.no_backup",
            undefined,
            "This account carries np-fake-signin's template settings (birth date 1983-04-12, the offline-adult flag off), and no copy from before is kept on this PS5, so the app cannot undo it. If the PS5 now asks to temporarily disable console restrictions before games open: Settings > Family and Parental Controls > PS5 Console Restrictions (passcode 0000 unless you changed it), and lift the restrictions there.",
          )}
        </div>
      )}

      {error && (
        <div className="mb-3">
          <ErrorCard
            title={tr("profile.np.failed", undefined, "Sign-in did not run")}
            detail={error}
          />
        </div>
      )}
      {done && (
        <div className="mb-3">
          <SuccessCard title={done} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {/* The project's build comes through the engine, so the web UI signs in too. */}
        <Button
          size="sm"
          variant="primary"
          leftIcon={<LogIn size={14} />}
          loading={!!busy}
          disabled={readiness.kind !== "ready" || !!busy}
          onClick={() => void signIn("project")}
          data-testid="profile-np-sign-in"
        >
          {busy ?? tr("profile.np.sign_in", undefined, "Sign in")}
        </Button>
        {desktop && (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<FileUp size={14} />}
            disabled={readiness.kind !== "ready" || !!busy}
            onClick={() => void signIn("file")}
            data-testid="profile-np-use-file"
          >
            {tr("profile.np.use_file", undefined, "Use a file instead…")}
          </Button>
        )}
        <span className="text-xs text-[var(--color-muted)]" data-testid="profile-np-build">
          {build?.tag
            ? tr(
                "profile.np.build_here",
                { version: build.tag },
                "Sends np-fake-signin {version} (PS5 build), or a newer one if the project has it.",
              )
            : tr(
                "profile.np.build_none",
                undefined,
                "Sign in gets the newest PS5 build of np-fake-signin from its project page. Only this computer needs internet for that, not the PS5.",
              )}
        </span>
        {/* Engine-only, so the web UI offers it too. */}
        {undo === "restore" && (
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<Undo2 size={14} />}
            loading={!!busy}
            disabled={!!busy}
            onClick={() => void undoSignIn()}
            title={tr(
              "profile.np.undo_hint",
              undefined,
              "A copy of this account's settings from before the sign-in is kept on the PS5; this puts it back.",
            )}
            data-testid="profile-np-undo"
          >
            {tr("profile.np.undo", undefined, "Undo sign-in")}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<ExternalLink size={14} />}
          onClick={() => void openExternalUrl(NP_FAKE_SIGNIN_RELEASES)}
          title={NP_FAKE_SIGNIN_RELEASES}
        >
          {tr("payloads_project_page", undefined, "Project page")}
        </Button>
        {/* Payloads is desktop-only: in the web UI this button led to the Connection screen. */}
        {desktop && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => navigate("/payloads")}
          >
            {tr("remotePlay_np_open_payloads", undefined, "Open Payloads")}
          </Button>
        )}
      </div>
    </Card>
  );
}

/** One line of the sign-in checklist: ticked when the console shows it done. */
function CheckItem({ n, ok, children }: { n: number; ok: boolean; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2" data-done={ok ? "1" : "0"}>
      <span className="mt-0.5 shrink-0" aria-hidden>
        {ok ? <Check size={12} className="text-[var(--color-good)]" /> : <Circle size={12} />}
      </span>
      <span>
        <span className="sr-only">{n}. </span>
        {children}
      </span>
    </li>
  );
}
