import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, call } from "../api";
import { t } from "../strings";
import {
  nextPollMs,
  parseLibrary,
  sendState,
  TORBOX_DIR,
  TORBOX_KINDS,
  type TorboxFile,
  type TorboxItem,
  type TorboxKind,
  type TorboxPoll,
  type TorboxSignin,
} from "./model";

export interface TorBoxViewProps {
  /** The Games section's view switch, shown under the title. */
  switcher?: ReactNode;
  /** null until the first answer. */
  signedIn: boolean | null;
  /** The code shown while the sign-in runs. */
  signin: TorboxSignin | null;
  /** How the last sign-in ended without a key: the code ran out, or TorBox said no. */
  note: TorboxPoll | null;
  kind: TorboxKind;
  /** null while the list loads. */
  items: TorboxItem[] | null;
  loadFailed: boolean;
  /** Files whose send is on its way. */
  sending: ReadonlySet<number>;
  /** The file whose send just started. */
  started: number | null;
  error: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onKind: (kind: TorboxKind) => void;
  onSend: (item: TorboxItem, file: TorboxFile) => void;
}

const KIND_LABEL: Record<TorboxKind, "cw_torbox_kind_torrents" | "cw_torbox_kind_webdl" | "cw_torbox_kind_usenet"> = {
  torrents: "cw_torbox_kind_torrents",
  webdl: "cw_torbox_kind_webdl",
  usenet: "cw_torbox_kind_usenet",
};

/** The TorBox section without state (tests render it directly). */
export function TorBoxView(p: TorBoxViewProps) {
  return (
    <div className="cw-torbox">
      <h1 className="cw-h1">{t("cw_torbox_title")}</h1>
      {p.switcher}
      <p className="cw-dim">{t("cw_torbox_intro")}</p>
      {p.error ? (
        <div className="cw-msg is-error" role="alert">
          {p.error}
        </div>
      ) : null}

      {p.signedIn === null ? <p className="cw-dim">{t("cw_home_loading")}</p> : null}

      {p.signedIn === false ? (
        <section className="cw-card cw-torbox-signin">
          {p.signin ? (
            <>
              <div className="cw-dim">{t("cw_torbox_code_label")}</div>
              <div className="cw-torbox-code" data-torbox-code>
                {p.signin.user_code}
              </div>
              <div className="cw-dim">{p.signin.verify_url}</div>
              <p className="cw-dim" role="status">
                {t("cw_torbox_waiting")}
              </p>
            </>
          ) : (
            <>
              <p className="cw-dim">{t("cw_torbox_signin_help")}</p>
              {p.note === "expired" ? (
                <div className="cw-msg is-error" role="alert">
                  {t("cw_torbox_expired")}
                </div>
              ) : null}
              {p.note === "denied" ? (
                <div className="cw-msg is-error" role="alert">
                  {t("cw_torbox_denied")}
                </div>
              ) : null}
              <button type="button" className="cw-focusable cw-button" onClick={p.onSignIn}>
                <span>{t("cw_torbox_signin_button")}</span>
              </button>
            </>
          )}
        </section>
      ) : null}

      {p.signedIn === true ? (
        <section className="cw-torbox-library">
          <div className="cw-quick">
            {TORBOX_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                className="cw-focusable cw-button"
                aria-pressed={p.kind === k}
                data-torbox-kind={k}
                onClick={() => p.onKind(k)}
              >
                <span>{t(KIND_LABEL[k])}</span>
              </button>
            ))}
            <button type="button" className="cw-focusable cw-button" onClick={p.onSignOut}>
              <span>{t("cw_torbox_sign_out")}</span>
            </button>
          </div>

          {p.loadFailed ? (
            <div className="cw-msg is-error" role="alert">
              {t("cw_torbox_error")}
            </div>
          ) : p.items === null ? (
            <p className="cw-dim">{t("cw_torbox_loading")}</p>
          ) : p.items.length === 0 ? (
            <p className="cw-dim">{t("cw_torbox_empty")}</p>
          ) : (
            p.items.map((item) => (
              <section key={item.id} className="cw-card cw-torbox-item">
                <div className="cw-torbox-name">{item.name}</div>
                {item.files.map((file) => {
                  const state = sendState(item, file);
                  const busy = p.sending.has(file.id);
                  return (
                    <div key={file.id} className="cw-torbox-file">
                      <span className="cw-torbox-file-name">{file.name}</span>
                      {state === "send" ? (
                        <button
                          type="button"
                          className="cw-focusable cw-button"
                          data-torbox-send={file.id}
                          aria-disabled={busy || undefined}
                          onClick={() => {
                            if (!busy) p.onSend(item, file);
                          }}
                        >
                          <span>{t("cw_torbox_download")}</span>
                        </button>
                      ) : (
                        <span className="cw-dim">
                          {t(state === "unfinished" ? "cw_torbox_not_finished" : "cw_torbox_only_packages")}
                        </span>
                      )}
                      {p.started === file.id ? (
                        <p className="cw-dim" role="status">
                          {t("cw_torbox_started")}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </section>
            ))
          )}
        </section>
      ) : null}
    </div>
  );
}

/** A send's failure is shown in one line; a 401 means the sign-in is gone and is asked for again. */
function isSignedOut(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401;
}

/** TorBox, a view of the Games section: signs in with a code, lists the library, sends a package to the PS5. */
export function TorBox({ switcher }: { switcher?: ReactNode } = {}) {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [signin, setSignin] = useState<TorboxSignin | null>(null);
  const [note, setNote] = useState<TorboxPoll | null>(null);
  const [kind, setKind] = useState<TorboxKind>("torrents");
  const [items, setItems] = useState<TorboxItem[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [sending, setSending] = useState<ReadonlySet<number>>(() => new Set());
  const [started, setStarted] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  /** Each sign-in attempt takes a new number; a poll of an older one stops. */
  const attempt = useRef(0);
  /** The latest library request wins over earlier ones still on their way. */
  const listing = useRef(0);

  useEffect(() => {
    // Set true here too: StrictMode runs the cleanup and then the effect again.
    live.current = true;
    return () => {
      live.current = false;
      attempt.current++;
    };
  }, []);

  useEffect(() => {
    call<{ signed_in: boolean }>("/api/torbox/status", {}).then(
      (r) => {
        if (live.current) setSignedIn(r.signed_in);
      },
      () => {
        if (live.current) {
          setSignedIn(false);
          setError(t("cw_torbox_error"));
        }
      },
    );
  }, []);

  const loadLibrary = useCallback((k: TorboxKind) => {
    const run = ++listing.current;
    setItems(null);
    setLoadFailed(false);
    call<unknown>("/api/torbox/library", { kind: k, offset: 0 }).then(
      (body) => {
        if (live.current && run === listing.current) setItems(parseLibrary(body));
      },
      (e) => {
        if (!live.current || run !== listing.current) return;
        if (isSignedOut(e)) {
          setSignedIn(false);
          return;
        }
        setLoadFailed(true);
      },
    );
  }, []);

  useEffect(() => {
    if (signedIn) loadLibrary(kind);
  }, [signedIn, kind, loadLibrary]);

  const signIn = useCallback(() => {
    const run = ++attempt.current;
    setNote(null);
    setError(null);
    call<TorboxSignin>("/api/torbox/signin/start", {}).then(
      (s) => {
        if (!live.current || run !== attempt.current) return;
        setSignin(s);
        let slowDowns = 0;
        const poll = () => {
          call<{ status: TorboxPoll }>("/api/torbox/signin/poll", {}).then(
            (r) => {
              if (!live.current || run !== attempt.current) return;
              if (r.status === "signed_in") {
                setSignin(null);
                setSignedIn(true);
                return;
              }
              if (r.status === "pending" || r.status === "slow_down") {
                if (r.status === "slow_down") slowDowns++;
                window.setTimeout(poll, nextPollMs(s.interval, slowDowns));
                return;
              }
              setSignin(null);
              setNote(r.status);
            },
            () => {
              if (!live.current || run !== attempt.current) return;
              setSignin(null);
              setError(t("cw_torbox_error"));
            },
          );
        };
        window.setTimeout(poll, nextPollMs(s.interval, 0));
      },
      () => {
        if (live.current && run === attempt.current) setError(t("cw_torbox_error"));
      },
    );
  }, []);

  const signOut = useCallback(() => {
    attempt.current++;
    setSignin(null);
    setNote(null);
    call<unknown>("/api/torbox/signout", {}).then(
      () => {
        if (!live.current) return;
        setSignedIn(false);
        setItems(null);
        setStarted(null);
      },
      () => {
        if (live.current) setError(t("cw_torbox_error"));
      },
    );
  }, []);

  const send = useCallback(
    (item: TorboxItem, file: TorboxFile) => {
      setError(null);
      setStarted(null);
      setSending((prev) => new Set(prev).add(file.id));
      // The folder may already be there: only the send's own answer decides if it worked.
      call<unknown>("/api/fs/mkdir", { path: TORBOX_DIR })
        .catch(() => undefined)
        .then(() =>
          call<unknown>("/api/torbox/download", {
            kind,
            item_id: item.id,
            file_id: file.id,
            dir: TORBOX_DIR,
            name: file.name,
            overwrite: false,
          }),
        )
        .then(
          () => {
            if (live.current) setStarted(file.id);
          },
          (e) => {
            if (!live.current) return;
            if (isSignedOut(e)) setSignedIn(false);
            else setError(t("cw_torbox_error"));
          },
        )
        .finally(() => {
          if (live.current)
            setSending((prev) => {
              const next = new Set(prev);
              next.delete(file.id);
              return next;
            });
        });
    },
    [kind],
  );

  return (
    <TorBoxView
      switcher={switcher}
      signedIn={signedIn}
      signin={signin}
      note={note}
      kind={kind}
      items={items}
      loadFailed={loadFailed}
      sending={sending}
      started={started}
      error={error}
      onSignIn={signIn}
      onSignOut={signOut}
      onKind={setKind}
      onSend={send}
    />
  );
}
