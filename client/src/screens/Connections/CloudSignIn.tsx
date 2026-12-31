// Signing in to a cloud drive, on the service's own page: the app never sees the password.

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, ExternalLink, RotateCcw } from "lucide-react";

import { RemoteApiError, remoteApi, type SignIn } from "../../api/remote";
import { Button, Input } from "../../components";
import { Spinner } from "../../components/Spinner";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { remoteErrorText } from "../../lib/remoteErrors";
import { useTr } from "../../state/lang";
import { QrCode } from "../Play/PhonePads";

const POLL_MS = 2000;
/** A sign-in the engine no longer has. */
const ENDED: SignIn = { status: "expired", code: "expired", error: "The sign-in is no longer waiting." };

/** A start or a finish the engine refused, as a sign-in that failed: with the engine's code, which
 *  the app has its own words for, and its hint. */
export function failedSignIn(e: unknown): SignIn {
  const refused = e instanceof RemoteApiError ? e : null;
  return {
    status: "failed",
    code: refused?.code ?? "io",
    error: e instanceof Error ? e.message : String(e),
    ...(refused?.hint ? { hint: refused.hint } : {}),
  };
}

export function CloudSignInView({
  service,
  state,
  busy,
  onOpen,
  onFinish,
  onRetry,
}: {
  service: string;
  state: SignIn;
  busy: boolean;
  onOpen: (url: string) => void;
  onFinish: (pasted: string) => void;
  onRetry: () => void;
}) {
  const tr = useTr();
  const [pasted, setPasted] = useState("");
  if (state.status === "none")
    return (
      <p className="flex items-center gap-2 text-sm text-[var(--color-muted)]" role="status">
        <Spinner size={14} /> {tr("cloud_preparing", undefined, "Preparing the sign-in…")}
      </p>
    );
  if (state.status === "done")
    return (
      <p className="flex items-center gap-2 text-sm text-[var(--color-good)]" role="status">
        <CheckCircle2 size={16} />
        {state.account
          ? tr("cloud_signed_in_as", { account: state.account }, "Signed in as {account}")
          : tr("cloud_signed_in", undefined, "Signed in")}
      </p>
    );
  if (state.status !== "waiting") {
    // The app's words for a place that does not answer are about a server of one's own ("check the
    // address, and that it is turned on"): for a cloud drive the engine's say what it was.
    const said = state.code === "not_reachable" ? null : remoteErrorText(state, tr);
    return (
      <div className="space-y-2" role="alert">
        <p className="text-sm text-[var(--color-bad)]">{said ?? state.error}</p>
        {state.hint && <p className="text-xs text-[var(--color-muted)]">{state.hint}</p>}
        <Button variant="secondary" size="sm" onClick={onRetry} loading={busy}>
          <RotateCcw size={14} />
          {tr("cloud_sign_in_again", undefined, "Sign in again")}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-3" data-testid="cloud-sign-in">
      <p className="text-sm">
        {tr("cloud_open_page", { service }, "Sign in on {service}'s own page. PS5Upload never sees your password.")}
      </p>
      {state.user_code && (
        <p className="text-sm">
          {tr("cloud_enter_code", undefined, "Enter this code there:")}{" "}
          <code className="select-all rounded bg-[var(--color-surface-3)] px-2 py-1 font-mono text-base" dir="ltr">
            {state.user_code}
          </code>
        </p>
      )}
      <Button onClick={() => onOpen(state.url)} data-testid="cloud-open">
        <ExternalLink size={14} />
        {tr("tn_open_link", undefined, "Open sign-in page")}
      </Button>
      {state.qr && (
        <div className="space-y-1">
          <p className="text-xs text-[var(--color-muted)]">{tr("tn_scan", undefined, "Or scan this on your phone")}</p>
          <QrCode text={state.qr} label={state.url} size={160} testId="cloud-qr" />
        </div>
      )}
      {state.paste && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (pasted.trim()) onFinish(pasted.trim());
          }}
        >
          <Input
            label={
              state.kind === "paste"
                ? tr("cloud_paste_code", undefined, "Paste the code from the page here")
                : tr(
                    "cloud_paste_address",
                    undefined,
                    "If the last page doesn't open, copy its address and paste it here",
                  )
            }
            value={pasted}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setPasted(e.target.value)}
            data-testid="cloud-paste"
          />
          <Button type="submit" variant="secondary" size="sm" disabled={!pasted.trim()} loading={busy}>
            {tr("cloud_paste_go", undefined, "Continue")}
          </Button>
        </form>
      )}
      <p className="flex items-center gap-2 text-xs text-[var(--color-muted)]" role="status">
        <Spinner size={12} /> {tr("cloud_waiting", undefined, "Waiting for you to sign in…")}
      </p>
    </div>
  );
}

/** Starts the sign-in of the saved connection `id`, follows it, and says when it is done. */
export function CloudSignIn({ id, service, onDone }: { id: string; service: string; onDone: () => void }) {
  const tr = useTr();
  const [state, setState] = useState<SignIn>({ status: "none" });
  const [busy, setBusy] = useState(false);
  const doneRef = useRef(onDone);
  const trRef = useRef(tr);
  useEffect(() => {
    doneRef.current = onDone;
    trRef.current = tr;
  });
  const start = useCallback(async () => {
    setBusy(true);
    try {
      setState(
        await remoteApi.startSignIn(
          id,
          trRef.current("cloud_tab_done", undefined, "Signed in. You can close this tab and go back to PS5Upload."),
          trRef.current(
            "cloud_tab_failed",
            undefined,
            "The sign-in was not completed. You can close this tab and go back to PS5Upload.",
          ),
        ),
      );
    } catch (e) {
      setState(failedSignIn(e));
    } finally {
      setBusy(false);
    }
  }, [id]);

  // One sign-in per visit; leaving ends one nobody finished.
  const finished = useRef(false);
  useEffect(() => {
    finished.current = false;
    void start();
    return () => {
      if (!finished.current) void remoteApi.cancelSignIn(id).catch(() => {});
    };
  }, [id, start]);

  const waiting = state.status === "waiting";
  useEffect(() => {
    if (!waiting) return;
    let gone = false;
    const t = setInterval(() => {
      // A missed answer is asked for again: the sign-in goes on in the engine.
      remoteApi.signInStatus(id).then(
        // None any more (the engine started again, or another page ended it): over, start again.
        (s) => !gone && setState(s.status === "none" ? ENDED : s),
        () => {},
      );
    }, POLL_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [waiting, id]);

  useEffect(() => {
    if (state.status !== "done") return;
    finished.current = true;
    doneRef.current();
  }, [state.status]);

  return (
    <CloudSignInView
      service={service}
      state={state}
      busy={busy}
      onOpen={(url) => void openExternalUrl(url)}
      onRetry={() => void start()}
      onFinish={(pasted) => {
        setBusy(true);
        remoteApi
          .finishSignIn(id, pasted)
          .then(setState, (e) => setState(failedSignIn(e)))
          .finally(() => setBusy(false));
      }}
    />
  );
}
