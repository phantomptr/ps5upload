// TorBox: sign in, browse what the account holds, and send a finished package to the PS5.
// The key and the lookups stay in the engine on this computer. A package is sent by the
// PS5's own installer, which fetches the file from the link the engine gives.

import { useEffect, useState } from "react";
import { Cloud, LogOut, Package } from "lucide-react";

import {
  isPackageFile,
  torboxLibrary,
  torboxLink,
  torboxSignInPoll,
  torboxSignInStart,
  torboxSignOut,
  torboxStatus,
  type TorboxFile,
  type TorboxItem,
  type TorboxKind,
  type TorboxSignIn,
} from "../../api/torbox";
import { Button, Card, PageHeader } from "../../components";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { useTr } from "../../state/lang";
import { pkgLibraryStore } from "../../state/pkgLibrary";
import { useConnectionStore } from "../../state/connection";

const KINDS: { id: TorboxKind; label: string }[] = [
  { id: "torrents", label: "Torrents" },
  { id: "webdl", label: "Web downloads" },
  { id: "usenet", label: "Usenet" },
];

/** Each time TorBox asks us to slow down, wait this much longer between polls. */
const SLOW_DOWN_MS = 5000;

/** A message on the screen: a translation key with its English, or a sentence from the engine. */
type Notice = { key: string; fallback: string } | { text: string };

type View = "loading" | "signedOut" | "signingIn" | "signedIn";

export function formatSize(bytes: number): string {
  if (bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function TorBoxScreen() {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host)?.trim() ?? "";

  const [view, setView] = useState<View>("loading");
  const [code, setCode] = useState<TorboxSignIn | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [kind, setKind] = useState<TorboxKind>("torrents");
  const [items, setItems] = useState<TorboxItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [sending, setSending] = useState<string | null>(null);

  // Is there a saved key? If not, the screen starts at the sign-in.
  useEffect(() => {
    let cancelled = false;
    torboxStatus()
      .then(({ signed_in }) => {
        if (!cancelled) setView(signed_in ? "signedIn" : "signedOut");
      })
      .catch((e) => {
        if (cancelled) return;
        setView("signedOut");
        setNotice({ text: messageOf(e) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // While a sign-in is waiting for the user, ask TorBox at its interval until it answers.
  useEffect(() => {
    if (view !== "signingIn" || !code) return;
    let cancelled = false;
    let delay = code.interval * 1000;
    let timer = 0;
    const tick = async () => {
      try {
        const { status } = await torboxSignInPoll();
        if (cancelled) return;
        if (status === "signed_in") {
          setCode(null);
          setView("signedIn");
          return;
        }
        if (status === "expired" || status === "denied") {
          setCode(null);
          setView("signedOut");
          setNotice(
            status === "expired"
              ? { key: "torbox_code_expired", fallback: "The code ran out. Start the sign-in again." }
              : { key: "torbox_denied", fallback: "TorBox did not approve the sign-in." },
          );
          return;
        }
        if (status === "slow_down") delay += SLOW_DOWN_MS;
      } catch (e) {
        if (cancelled) return;
        setCode(null);
        setView("signedOut");
        setNotice({ text: messageOf(e) });
        return;
      }
      timer = window.setTimeout(tick, delay);
    };
    timer = window.setTimeout(tick, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [view, code]);

  // The list for the chosen kind, loaded once the account is signed in.
  useEffect(() => {
    if (view !== "signedIn") return;
    let cancelled = false;
    setLoading(true);
    setItems([]);
    setOpenId(null);
    torboxLibrary(kind)
      .then((list) => {
        if (!cancelled) setItems(list);
      })
      .catch((e) => {
        if (!cancelled) setNotice({ text: messageOf(e) });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [view, kind]);

  async function startSignIn() {
    setNotice(null);
    try {
      setCode(await torboxSignInStart());
      setView("signingIn");
    } catch (e) {
      setNotice({ text: messageOf(e) });
    }
  }

  async function signOut() {
    setNotice(null);
    try {
      await torboxSignOut();
      setItems([]);
      setView("signedOut");
    } catch (e) {
      setNotice({ text: messageOf(e) });
    }
  }

  async function sendToPs5(item: TorboxItem, file: TorboxFile) {
    if (!host) {
      setNotice({ key: "torbox_connect_first", fallback: "Connect a PS5 first, then send the file." });
      return;
    }
    setSending(`${item.id}:${file.id}`);
    setNotice(null);
    try {
      const url = await torboxLink(kind, item.id, file.id);
      const result = await pkgLibraryStore(host).getState().installUrl(url, host, {
        mode: "direct",
        displayName: file.name,
      });
      setNotice(
        result.ok
          ? { key: "torbox_sent", fallback: "Sent. The PS5 is downloading and installing it." }
          : { text: result.message ?? "The PS5 did not take the file." },
      );
    } catch (e) {
      setNotice({ text: messageOf(e) });
    } finally {
      setSending(null);
    }
  }

  const noticeText = notice ? ("key" in notice ? tr(notice.key, notice.fallback) : notice.text) : null;
  const signedIn = view === "signedIn";

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        icon={Cloud}
        title={tr("torbox_title", "TorBox")}
        description={tr(
          "torbox_description",
          "Your TorBox downloads. Send a finished package straight to the PS5.",
        )}
        right={
          signedIn ? (
            <Button size="sm" variant="ghost" onClick={signOut}>
              <LogOut size={14} aria-hidden="true" />
              {tr("torbox_sign_out", "Sign out")}
            </Button>
          ) : null
        }
      />

      {noticeText ? (
        <p role="status" className="text-sm text-[var(--color-bad)]">
          {noticeText}
        </p>
      ) : null}

      {view === "loading" ? (
        <p className="text-sm text-[var(--color-muted)]">{tr("torbox_checking", "Checking TorBox…")}</p>
      ) : null}

      {view === "signedOut" ? (
        <Card title={tr("torbox_signin_title", "Sign in to TorBox")} icon={Cloud}>
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "torbox_signin_help",
              "You get a code to enter on TorBox's sign-in page. The key stays on this computer.",
            )}
          </p>
          <div className="mt-3">
            <Button variant="primary" onClick={startSignIn}>
              {tr("torbox_signin_button", "Sign in to TorBox")}
            </Button>
          </div>
        </Card>
      ) : null}

      {view === "signingIn" && code ? (
        <Card title={tr("torbox_code_title", "Enter this code on TorBox")} icon={Cloud}>
          <p className="font-mono text-2xl tracking-widest" aria-label={tr("torbox_code_label", "Sign-in code")}>
            {code.user_code}
          </p>
          <p className="mt-2 text-sm">
            <a
              href={code.verify_url}
              onClick={(e) => {
                e.preventDefault();
                void openExternalUrl(code.verify_url);
              }}
              className="underline"
            >
              {code.verify_url}
            </a>
          </p>
          <p className="mt-2 text-xs text-[var(--color-muted)]">
            {tr("torbox_waiting", "Waiting for TorBox to approve the sign-in…")}
          </p>
        </Card>
      ) : null}

      {signedIn ? (
        <>
          <div role="group" aria-label={tr("torbox_kinds", "Kind of download")} className="flex flex-wrap gap-2">
            {KINDS.map((k) => (
              <Button
                key={k.id}
                size="sm"
                variant={kind === k.id ? "primary" : "secondary"}
                aria-pressed={kind === k.id}
                onClick={() => setKind(k.id)}
              >
                {k.label}
              </Button>
            ))}
          </div>

          {loading ? (
            <p className="text-sm text-[var(--color-muted)]">{tr("torbox_loading", "Loading your list…")}</p>
          ) : items.length === 0 ? (
            <p className="text-sm text-[var(--color-muted)]">
              {tr("torbox_empty", "Nothing here yet. Add downloads on TorBox's website and they appear here.")}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((item) => {
                const open = openId === item.id;
                return (
                  <li key={item.id} className="rounded-lg border border-[var(--color-border)]">
                    <div className="flex items-center gap-3 p-3">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold">{item.name}</p>
                        <p className="text-xs text-[var(--color-muted)]">
                          {formatSize(item.size)} ·{" "}
                          {item.finished
                            ? tr("torbox_ready", "Ready")
                            : tr("torbox_not_finished", "Still downloading on TorBox")}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-expanded={open}
                        onClick={() => setOpenId(open ? null : item.id)}
                      >
                        {open ? tr("torbox_hide_files", "Hide files") : tr("torbox_show_files", "Files")}
                      </Button>
                    </div>
                    {open ? (
                      <ul className="border-t border-[var(--color-border)]">
                        {item.files.length === 0 ? (
                          <li className="px-3 py-2 text-xs text-[var(--color-muted)]">
                            {tr("torbox_no_files", "No files in this download.")}
                          </li>
                        ) : null}
                        {item.files.map((file) => {
                          const sendable = item.finished && isPackageFile(file.name);
                          return (
                            <li key={file.id} className="flex items-center gap-3 px-3 py-2">
                              <Package size={14} aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate text-sm">{file.name}</span>
                              <span className="text-xs text-[var(--color-muted)]">{formatSize(file.size)}</span>
                              {sendable ? (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={sending !== null}
                                  onClick={() => void sendToPs5(item, file)}
                                >
                                  {tr("torbox_send", "Send to PS5")}
                                </Button>
                              ) : (
                                <span className="text-xs text-[var(--color-muted)]">
                                  {item.finished
                                    ? tr("torbox_only_packages", "Only packages can be sent")
                                    : tr("torbox_wait_finish", "Wait until it finishes")}
                                </span>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}
