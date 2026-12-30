// Saved servers: add, test, edit, delete, and browse. Every "Browse…" in the app that reads a
// source lists these in its ▾ menu.

import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { Activity, FolderOpen, LogIn, LogOut, Network, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";

import { Button, Card, ErrorCard, OverflowMenu, SectionHeading, type OverflowMenuItem } from "../../components";
import { PlaceIcon } from "../../components/PlaceIcon";
import { useConfirm } from "../../components/ConfirmDialog";
import { RemoteApiError, remoteApi, type CloudService, type Connection, type TestResult } from "../../api/remote";
import { useConnectionsStore, type ConnStatus } from "../../state/connections";
import { useTr } from "../../state/lang";
import { browseServer } from "../../lib/browseServer";
import { isCloud, placeById, placeName, placeOf } from "../../lib/places";
import { faqLink } from "../../lib/installErrorDoc";
import { CloudSignIn } from "./CloudSignIn";
import { ConsoleShares } from "./ConsoleShares";
import { PlacePicker } from "./PlacePicker";
import {
  ConnectionFormView,
  DEFAULT_PORT,
  emptyForm,
  formForPlace,
  formOf,
  toRequest,
  type FormValue,
} from "./ConnectionForm";

/** A failed call as a failed test, with the engine's code and hint kept. */
function asResult(e: unknown): TestResult {
  return {
    ok: false,
    error: e instanceof Error ? e.message : String(e),
    ...(e instanceof RemoteApiError ? { code: e.code, hint: e.hint, host_key: e.hostKey } : {}),
  };
}

/** What the engine last said about a connection: a cloud drive's sign-in needs no check to know. */
export function shownStatus(c: Connection, checked: ConnStatus | undefined): ConnStatus | undefined {
  if (c.cloud && c.cloud.sign_in !== "ok") return "signed-out";
  return checked;
}

function StatusDot({ status }: { status: ConnStatus | undefined }) {
  const tr = useTr();
  const [color, text] =
    status === "reachable"
      ? ["bg-[var(--color-good)]", tr("conn_status_ok", undefined, "Reachable")]
      : status === "auth-failed"
        ? ["bg-[var(--color-bad)]", tr("conn_status_auth", undefined, "Sign-in failed")]
        : status === "signed-out"
          ? ["bg-[var(--color-warn)]", tr("conn_status_signed_out", undefined, "Signed out")]
          : status === "offline"
            ? ["bg-[var(--color-muted)]", tr("conn_status_offline", undefined, "Offline")]
            : ["bg-[var(--color-border)]", tr("conn_status_unknown", undefined, "Not checked")];
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-[var(--color-muted)]">
      <span className={`h-2 w-2 rounded-full ${color}`} aria-hidden />
      {text}
    </span>
  );
}

/**
 * Servers, as a section of Shared Folders: your NAS and servers (SMB, FTP, FTPS, SFTP), then
 * the shares the PS5 itself uses. It was the Network shares screen; Mesh Drives sit beside it
 * now.
 */
export function ServersSection() {
  const tr = useTr();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { confirm, dialog } = useConfirm();
  const connections = useConnectionsStore((s) => s.connections);
  const loaded = useConnectionsStore((s) => s.loaded);
  const status = useConnectionsStore((s) => s.status);
  const load = useConnectionsStore((s) => s.load);
  const save = useConnectionsStore((s) => s.save);
  const remove = useConnectionsStore((s) => s.remove);
  const check = useConnectionsStore((s) => s.check);

  const [error, setError] = useState<string | null>(null);
  /** null = form closed; "" = adding; otherwise the id being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<FormValue>(emptyForm());
  const [shares, setShares] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState(false);
  /** Adding: the place is still to be picked. */
  const [picking, setPicking] = useState(false);
  /** The saved cloud drive that is being signed in to. */
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [services, setServices] = useState<CloudService[]>([]);
  const keyInput = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  /** Counts the forms shown: what comes back for one that was closed or replaced is dropped. */
  const shown = useRef(0);
  useEffect(
    () => () => {
      shown.current++;
    },
    [],
  );
  /** Whether the form shown now is still the one this was asked for. */
  const sameForm = () => {
    const n = shown.current;
    return () => shown.current === n;
  };

  const refresh = useCallback(async () => {
    setError(null);
    try {
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [load]);

  useEffect(() => {
    void refresh();
    // An older engine has no cloud drives: none are offered then.
    remoteApi.cloudServices().then(setServices, () => {});
  }, [refresh]);

  // Check every server once the list is in, so the dots mean something. Not the cloud drives: the
  // engine knows whether they are signed in, and a check uses up the few requests Baidu allows.
  useEffect(() => {
    if (!loaded) return;
    for (const c of useConnectionsStore.getState().connections) if (!isCloud(c.protocol)) void check(c.id);
  }, [loaded, check]);

  const openForm = useCallback((c: Connection | null) => {
    shown.current++;
    setBusy(false);
    setEditing(c ? c.id : "");
    setPicking(!c);
    setSigningIn(null);
    setForm(c ? formOf(c) : emptyForm());
    setShares([]);
    setTestResult(null);
  }, []);

  // /connections?add=1 and ?edit=<id> come from the Browse menu, Home and the picker.
  useEffect(() => {
    if (!loaded) return;
    const edit = params.get("edit");
    if (params.get("add")) openForm(null);
    else if (edit) openForm(connections.find((c) => c.id === edit) ?? null);
    else return;
    setParams({}, { replace: true });
  }, [loaded, params, connections, openForm, setParams]);

  // Opened from a row further down (Edit, Sign in): bring it into view.
  useEffect(() => {
    if (editing !== null) panel.current?.scrollIntoView({ block: "nearest" });
  }, [editing, signingIn, picking]);

  const current = editing ? connections.find((c) => c.id === editing) : undefined;
  const browse = (c: Connection) =>
    browseServer(c, navigate, tr("conn_need_ps5", undefined, "Connect to a PS5 to install."));
  const service = services.find((x) => x.id === form.protocol) ?? null;
  /** A connection nobody named is called after its place or its server. */
  const request = () => toRequest(form, form.host.trim() ? undefined : placeName(form.place, tr));
  const formBody = () => {
    const { connection, secret } = request();
    return { ...(editing ? { id: editing } : {}), connection, ...secret };
  };

  const onChange = (v: FormValue) => {
    setForm(v);
    setTestResult(null);
  };

  const close = () => {
    shown.current++;
    setBusy(false);
    setEditing(null);
    setPicking(false);
    setSigningIn(null);
  };

  /** Saves the form; then signs in (a cloud drive), or closes and opens a new place's folders. */
  const saveForm = async (still: () => boolean) => {
    const { connection, secret } = request();
    const added = !editing;
    const saved = await save(editing || null, connection, secret);
    if (!still()) return;
    if (isCloud(saved.protocol)) {
      // Only its name or start folder changed: the sign-in stands.
      if (!added && saved.cloud?.sign_in === "ok") return close();
      setEditing(saved.id);
      setSigningIn(saved.id);
      return;
    }
    close();
    void check(saved.id);
    if (added) browse(saved);
  };

  /** Runs one step of the form, for as long as that form is shown. */
  const withForm = async (step: (still: () => boolean) => Promise<void>) => {
    const still = sameForm();
    setBusy(true);
    try {
      await step(still);
    } catch (e) {
      if (still()) setTestResult(asResult(e));
    } finally {
      if (still()) setBusy(false);
    }
  };

  /** Save anyway: kept although the try failed. */
  const onSave = () => withForm(saveForm);

  /** One press: try it, and keep it when it works. Cancel meanwhile keeps nothing. */
  const onConnect = () =>
    withForm(async (still) => {
      // A cloud drive is tried by signing in, which needs it saved.
      if (!isCloud(form.protocol)) {
        const r = await remoteApi.test(formBody());
        if (!still()) return;
        setTestResult(r);
        if (!r.ok) return;
      }
      await saveForm(still);
    });

  const signIn = (c: Connection) => {
    shown.current++;
    setBusy(false);
    setPicking(false);
    setForm(formOf(c));
    setTestResult(null);
    setEditing(c.id);
    setSigningIn(c.id);
  };

  const onSignOut = async (c: Connection) => {
    try {
      await remoteApi.signOut(c.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Trusting a server's key: it is kept on the saved connection, so the form is saved first, as it
   *  is typed now (an edit too: the key belongs to the address in the form). */
  const onAcceptHostKey = (fingerprint: string) =>
    withForm(async (still) => {
      const { connection, secret } = request();
      const added = !editing;
      const saved = await save(editing || null, connection, secret);
      if (!still()) return;
      setEditing(saved.id);
      await remoteApi.acceptHostKey(saved.id, fingerprint);
      const r = await remoteApi.test(saved.id);
      // The list's copy has no key yet.
      void load().catch(() => {});
      if (!still()) return;
      if (!r.ok) return setTestResult(r);
      close();
      void check(saved.id);
      if (added) browse(saved);
    });

  const onListShares = async () => {
    try {
      setShares((await remoteApi.shares(formBody())).map((s) => s.name));
    } catch (e) {
      setTestResult(asResult(e));
    }
  };

  const onKeyFile = async (file: File | undefined) => {
    if (!file) return;
    const pem = await file.text();
    onChange({ ...form, keyPem: pem, keyName: file.name });
  };

  const onDelete = async (c: Connection) => {
    const ok = await confirm({
      title: tr("conn_delete_title", { name: c.name }, `Remove ${c.name}?`),
      message: tr(
        "conn_delete_body",
        undefined,
        "Its saved password or key is deleted too. Nothing on the server changes.",
      ),
      confirmLabel: tr("conn_delete", undefined, "Remove"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove(c.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const actionsOf = (c: Connection): OverflowMenuItem[] => [
    {
      label: tr("conn_test", undefined, "Test"),
      icon: <Activity size={12} />,
      onSelect: () => void check(c.id),
    },
    { label: tr("conn_edit", undefined, "Edit"), icon: <Pencil size={12} />, onSelect: () => openForm(c) },
    ...(c.cloud?.sign_in === "ok"
      ? [
          {
            label: tr("cloud_sign_out", undefined, "Sign out"),
            icon: <LogOut size={12} />,
            onSelect: () => void onSignOut(c),
          },
        ]
      : []),
    {
      label: tr("conn_delete", undefined, "Remove"),
      icon: <Trash2 size={12} />,
      onSelect: () => void onDelete(c),
      destructive: true,
      separator: true,
    },
  ];

  return (
    <section aria-labelledby="servers-heading" className="space-y-4">
      {dialog}
      <SectionHeading
        id="servers-heading"
        icon={Network}
        // "Servers" inside Shared Folders: a NAS or a shared folder, over SMB, FTP, SFTP or WebDAV.
        title={tr("places_title", undefined, "Servers and cloud drives")}
        description={tr(
          "places_subtitle",
          undefined,
          "Games and files on your NAS, other computers and cloud drives. Wherever you browse, they are in the ▾ next to Browse.",
        )}
        right={
          <>
            <Button variant="ghost" onClick={() => void refresh()}>
              <RefreshCw size={16} />
              {tr("refresh", undefined, "Refresh")}
            </Button>
            <Button variant="secondary" onClick={() => openForm(null)}>
              <Plus size={16} />
              {tr("place_add", undefined, "Add a place")}
            </Button>
          </>
        }
      />
      {error && (
        <div>
          <ErrorCard
            title={tr("connections_failed", undefined, "Something went wrong with your servers")}
            detail={error}
            action={
              <Button variant="secondary" size="sm" onClick={() => void refresh()}>
                {tr("connections_retry", undefined, "Retry")}
              </Button>
            }
          />
        </div>
      )}

      {editing !== null && (
        <div ref={panel} className="scroll-mt-20">
          <Card
            title={
              editing
                ? tr("conn_edit_title", { name: current?.name ?? "" }, `Edit ${current?.name ?? ""}`)
                : picking
                  ? tr("place_question", undefined, "Where are your games?")
                  : placeName(form.place, tr)
            }
          >
            {picking ? (
              <div className="space-y-4">
                <PlacePicker
                  services={services}
                  onPick={(pl) => {
                    setForm(formForPlace(pl));
                    setPicking(false);
                  }}
                />
                <div className="flex justify-end">
                  <Button variant="ghost" onClick={close}>
                    {tr("cancel", undefined, "Cancel")}
                  </Button>
                </div>
              </div>
            ) : signingIn ? (
              <div className="space-y-4">
                <CloudSignIn
                  key={signingIn}
                  id={signingIn}
                  service={placeName(form.place, tr)}
                  onDone={() => {
                    const id = signingIn;
                    void load()
                      .then(() => {
                        close();
                        const c = useConnectionsStore.getState().connections.find((x) => x.id === id);
                        if (c) browse(c);
                      })
                      .catch(() => {});
                  }}
                />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setSigningIn(null)}>
                    {tr("navigation_back", undefined, "Back")}
                  </Button>
                </div>
              </div>
            ) : (
              <ConnectionFormView
                key={form.place}
                value={form}
                service={service}
                onGuide={() =>
                  navigate(faqLink(placeById(form.place).id === "baidu" ? "Baidu" : placeName(form.place, tr)))
                }
                onChange={onChange}
                shares={shares}
                testResult={testResult}
                busy={busy}
                hasSavedSecret={!!current?.has_secret}
                savedUser={current && isCloud(current.protocol) ? current.user : null}
                savedFromRoot={current ? !!current.from_root : null}
                onConnect={() => void onConnect()}
                onSave={() => void onSave()}
                onCancel={close}
                onAcceptHostKey={(fp) => void onAcceptHostKey(fp)}
                onPickKeyFile={() => keyInput.current?.click()}
                onListShares={() => void onListShares()}
              />
            )}
            <input
              ref={keyInput}
              type="file"
              className="hidden"
              onChange={(e) => void onKeyFile(e.target.files?.[0])}
            />
          </Card>
        </div>
      )}

      {loaded && connections.length === 0 && editing === null ? (
        <Card>
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <Network size={28} className="text-[var(--color-muted)]" />
            <p className="text-sm font-medium">{tr("places_empty_title", undefined, "No places yet")}</p>
            <p className="max-w-md text-xs text-[var(--color-muted)]">
              {tr(
                "places_empty_body",
                undefined,
                "Add your NAS, another computer or a cloud drive, and pick games straight from it.",
              )}
            </p>
            <Button variant="primary" onClick={() => openForm(null)}>
              <Plus size={16} />
              {tr("place_add", undefined, "Add a place")}
            </Button>
          </div>
        </Card>
      ) : (
        <ul className="space-y-2">
          {connections.map((c) => {
            const place = placeOf(c);
            const st = shownStatus(c, status[c.id]);
            const where = isCloud(c.protocol)
              ? (c.cloud?.account ?? "")
              : `${c.host}${c.port !== DEFAULT_PORT[c.protocol] ? `:${c.port}` : ""}${c.share ? ` / ${c.share}` : ""}`;
            return (
              <li key={c.id}>
                <Card>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="flex min-w-0 flex-1 basis-[13rem] items-center gap-3">
                      <PlaceIcon id={place.id} size={20} className="text-[var(--color-accent)]" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{c.name}</div>
                        <div className="truncate text-xs text-[var(--color-muted)]">
                          {placeName(place.id, tr) !== c.name && placeName(place.id, tr)}
                          {placeName(place.id, tr) !== c.name && where && ", "}
                          {where && <bdi>{where}</bdi>}
                        </div>
                      </div>
                    </div>
                    <StatusDot status={st ?? (c.cloud?.sign_in === "ok" ? "reachable" : undefined)} />
                    <div className="flex items-center gap-1">
                      {st === "signed-out" ? (
                        <Button variant="primary" size="sm" onClick={() => signIn(c)}>
                          <LogIn size={14} />
                          {tr("cloud_sign_in", undefined, "Sign in")}
                        </Button>
                      ) : st === "auth-failed" ? (
                        <Button variant="secondary" size="sm" onClick={() => openForm(c)}>
                          <Pencil size={14} />
                          {tr("conn_edit", undefined, "Edit")}
                        </Button>
                      ) : (
                        <Button variant="secondary" size="sm" onClick={() => browse(c)}>
                          <FolderOpen size={14} />
                          {tr("conn_browse", undefined, "Browse")}
                        </Button>
                      )}
                      <OverflowMenu items={actionsOf(c)} />
                    </div>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
      <ConsoleShares pcServers={connections} />
    </section>
  );
}
