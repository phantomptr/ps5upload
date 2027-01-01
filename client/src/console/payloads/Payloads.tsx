import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshCw, Rocket } from "lucide-react";
import { formatBytes } from "../../lib/format";
import { filesErrorText } from "../files/Files";
import { loadPayload, payloadErrorText } from "../files/pkg";
import { errorText, volumeLabel, type Message } from "../home/Home";
import { onNavAction } from "../nav";
import { t } from "../strings";
import { formatDateTime } from "../time";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { latestOnly } from "../ui/latest";
import { anchorOf, focusLost, refocusIfLost, restoreFocus, type FocusAnchor } from "../ui/restoreFocus";
import { findPayloads, type PayloadFile, type PayloadScan } from "./model";

const MESSAGE_MS = 8_000;

export interface PayloadsViewProps {
  /** The System section's view switch, shown under the title. */
  switcher?: ReactNode;
  scan: PayloadScan | null;
  loading: boolean;
  loadError: string | null;
  message: Message | null;
  ask: PayloadFile | null;
  busy: boolean;
  askError: string | null;
  onRefresh: () => void;
  onAsk: (f: PayloadFile) => void;
  onConfirm: () => void;
  onDismiss: () => void;
}

function PayloadRow({ f, drive, onAsk }: { f: PayloadFile; drive: string; onAsk: (f: PayloadFile) => void }) {
  const facts = [formatBytes(f.size), f.mtime ? formatDateTime(f.mtime * 1000) : null].filter((x): x is string => !!x);
  return (
    <li className="cw-task-item" data-nav-item>
      <button type="button" className="cw-focusable cw-proc" data-payload={f.path} onClick={() => onAsk(f)}>
        <Rocket className="cw-task-icon" aria-hidden />
        <span className="cw-task-text">
          <span className="cw-task-title">
            {f.name}
            <span className="cw-tag">{drive}</span>
          </span>
          <span className="cw-dim cw-mono cw-task-sub">{f.folder}</span>
          <span className="cw-dim cw-task-sub">{facts.join(" · ")}</span>
        </span>
      </button>
    </li>
  );
}

/** Payloads without state: everything comes in through props (tests render it directly). */
export function PayloadsView(p: PayloadsViewProps) {
  const s = p.scan;
  const driveName = (path: string) => {
    const v = s?.volumes.find((x) => x.path.replace(/\/+$/, "") === path);
    return v ? volumeLabel(v) : path === "/data" ? t("cw_home_vol_internal") : path;
  };
  return (
    <div className="cw-payloads-section">
      <h1 className="cw-h1">
        {t("cw_payloads_title")}
        {s ? <span className="cw-tag">{s.files.length}</span> : null}
      </h1>
      {p.switcher}
      <p className="cw-dim">{t("cw_payloads_intro")}</p>
      <div className="cw-toolbar">
        {/* Never disabled while it reads: a disabled button drops the focus. */}
        <button
          type="button"
          className="cw-focusable cw-button"
          data-action="payloads-refresh"
          aria-busy={p.loading || undefined}
          onClick={p.onRefresh}
        >
          <RefreshCw aria-hidden />
          <span>{t("cw_cheats_refresh")}</span>
        </button>
        {p.loading ? (
          <span className="cw-dim" role="status">
            {t("cw_home_loading")}
          </span>
        ) : null}
      </div>
      {p.loadError ? (
        <div className="cw-msg is-error" role="alert">
          {p.loadError}
        </div>
      ) : null}
      {p.message ? (
        <div className={`cw-msg ${p.message.tone === "error" ? "is-error" : "is-info"}`} role={p.message.tone === "error" ? "alert" : "status"}>
          {p.message.text}
        </div>
      ) : null}
      {s && s.unread.length ? (
        <p className="cw-dim cw-payloads-note">{t("cw_payloads_unread", { path: s.unread.join(", ") })}</p>
      ) : null}
      {s && s.cut ? <p className="cw-dim">{t("cw_payloads_cut")}</p> : null}
      {s && s.files.length ? (
        <ul className="cw-tasks cw-procs cw-payloads" data-nav-list aria-label={t("cw_payloads_title")}>
          {s.files.map((f) => (
            <PayloadRow key={f.path} f={f} drive={driveName(f.drive)} onAsk={p.onAsk} />
          ))}
        </ul>
      ) : s ? (
        <p>{t("cw_payloads_none")}</p>
      ) : null}
      {p.ask ? (
        <ConfirmDialog
          title={t("cw_payload_title", { name: p.ask.name })}
          body={t("cw_payload_body")}
          confirmLabel={t("cw_payload_load")}
          busy={p.busy}
          error={p.askError}
          onConfirm={p.onConfirm}
          onCancel={p.onDismiss}
        >
          <p className="cw-dim cw-mono cw-payloads-note">{p.ask.path}</p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/**
 * System › Payloads: what lies in the usual payload folders, each started the way Files' Load
 * payload does it (the same question, the same route and refusals). Nothing starts by itself.
 */
export function Payloads({ switcher }: { switcher?: ReactNode }) {
  const [scan, setScan] = useState<PayloadScan | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [ask, setAsk] = useState<PayloadFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  const asked = useRef<PayloadFile | null>(null);
  const reading = useRef(0);
  const anchor = useRef<FocusAnchor | null>(null);
  const order = useRef(latestOnly()).current;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!message) return;
    const id = setTimeout(() => setMessage(null), MESSAGE_MS);
    return () => clearTimeout(id);
  }, [message]);

  const load = useCallback(async () => {
    const n = order.start();
    reading.current = n;
    setLoading(true);
    try {
      const r = await findPayloads();
      if (!live.current || !order.take(n)) return;
      const el = document.activeElement;
      anchor.current = root.current?.contains(el) ? anchorOf(el) : null;
      setScan(r);
      setLoadError(null);
    } catch (e) {
      if (live.current && order.take(n)) setLoadError(errorText(e));
    } finally {
      if (live.current && reading.current === n) setLoading(false);
    }
  }, [order]);
  useEffect(() => {
    void load();
  }, [load]);
  // The focused file went with a refresh: the one now in its place, or Refresh when none is left.
  useEffect(() => {
    if (anchor.current && focusLost()) {
      if (scan?.files.length) restoreFocus(anchor.current);
      else refocusIfLost(root.current, ['[data-action="payloads-refresh"]']);
    }
    anchor.current = null;
  }, [scan]);
  useEffect(
    () =>
      onNavAction(
        (a) => {
          if (a === "refresh") void load();
          return false;
        },
        () => root.current,
      ),
    [load],
  );

  const open = useCallback((f: PayloadFile | null) => {
    asked.current = f;
    setAsk(f);
    setAskError(null);
    setBusy(false);
  }, []);

  const onConfirm = useCallback(() => {
    const f = asked.current;
    if (!f || busy) return;
    setBusy(true);
    setAskError(null);
    loadPayload(f.path).then(
      () => {
        if (!live.current) return;
        if (asked.current === f) open(null);
        setMessage({ tone: "info", text: t("cw_payload_done", { name: f.name }) });
      },
      (e: unknown) => {
        if (!live.current) return;
        const text = payloadErrorText(e, filesErrorText) ?? t("cw_payload_err_send");
        // The question was closed meanwhile: said in the page instead.
        if (asked.current !== f) return setMessage({ tone: "error", text });
        setBusy(false);
        setAskError(text);
      },
    );
  }, [busy, open]);

  return (
    <div ref={root}>
      <PayloadsView
        switcher={switcher}
        scan={scan}
        loading={loading}
        loadError={loadError}
        message={message}
        ask={ask}
        busy={busy}
        askError={askError}
        onRefresh={() => void load()}
        onAsk={open}
        onConfirm={onConfirm}
        onDismiss={() => open(null)}
      />
    </div>
  );
}
