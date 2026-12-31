import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { Keyboard, Send, Square } from "lucide-react";

import { sendTextApi, SendTextError, type SendTextSetup, type SendTextState } from "../api/sendText";
import { cantType, cleanPaste, layoutName, sendTextErrorText, showChar } from "../lib/sendText";
import { useLangStore, useTr } from "../state/lang";
import { profileNameForHost, useRosterStore } from "../state/roster";
import { followSendText, layoutFor, running, useSendTextStore } from "../state/sendText";
import { Button } from "./Button";
import { Checkbox } from "./Checkbox";
import { Modal } from "./Modal";
import { ProgressBar } from "./ProgressBar";
import { Select } from "./Select";

/** At most this many characters are named as ones the keyboard can't type. */
const SHOW_BAD = 12;

/** Send text to the PS5 (#1446), over the whole app: opened with `openSendText(host)`. */
export function SendTextHost() {
  const host = useSendTextStore((s) => s.host);
  if (!host) return null;
  return <SendTextDialog key={host} host={host} />;
}

function codeOf(e: unknown): string {
  return e instanceof SendTextError ? e.code : "engine";
}

function SendTextDialog({ host }: { host: string }) {
  const close = useSendTextStore((s) => s.close);
  const layouts = useSendTextStore((s) => s.layouts);
  const setLayout = useSendTextStore((s) => s.setLayout);
  const name = useRosterStore((s) => profileNameForHost(host, s.profiles));
  const [setup, setSetup] = useState<SendTextSetup | null>(null);
  const [text, setText] = useState("");
  const [enter, setEnter] = useState(false);
  const [state, setState] = useState<SendTextState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const live = useRef(true);

  const ask = () => {
    void sendTextApi.setup(host).then(
      (s) => {
        if (!live.current) return;
        setSetup(s);
        setError(s.err);
      },
      (e: unknown) => live.current && setError(codeOf(e)),
    );
  };
  const askRef = useRef(ask);
  useEffect(() => {
    live.current = true;
    askRef.current();
    return () => {
      live.current = false;
    };
  }, []);

  const layout = layoutFor(layouts, host, setup?.layouts ?? [], setup?.ps5_layout ?? null);
  const typing = sending || running(state);
  const send = async () => {
    setSending(true);
    setError(null);
    setState(null);
    try {
      const started = await sendTextApi.start(host, text, layout, enter);
      const end = await followSendText(host, started, (s) => live.current && setState(s));
      // Typed: the text is not kept, and the field is ready for the next one.
      if (live.current && end.state === "done") setText("");
    } catch (e) {
      if (live.current) setError(codeOf(e));
    } finally {
      if (live.current) setSending(false);
    }
  };
  const stop = () => void sendTextApi.stop(host).catch(() => {});
  const leave = () => {
    // Nobody is there to stop it any more.
    if (typing) stop();
    close();
  };
  // Opened from a page that is left (Back): the dialog goes with it.
  const { pathname } = useLocation();
  const openedOn = useRef(pathname);
  const leaveRef = useRef(leave);
  useEffect(() => {
    leaveRef.current = leave;
  });
  useEffect(() => {
    if (pathname !== openedOn.current) leaveRef.current();
  }, [pathname]);

  return (
    <SendTextView
      name={name}
      setup={setup}
      layout={layout}
      text={text}
      enter={enter}
      state={state}
      error={error}
      typing={typing}
      onText={(t) => {
        setText(cleanPaste(t));
        if (state && !typing) setState(null);
      }}
      onLayout={(l) => setLayout(host, l)}
      onEnter={setEnter}
      onSend={() => void send()}
      onStop={stop}
      onRetry={ask}
      onClose={leave}
    />
  );
}

export interface SendTextViewProps {
  name: string;
  /** Null until the engine answered. */
  setup: SendTextSetup | null;
  layout: string;
  text: string;
  enter: boolean;
  state: SendTextState | null;
  error: string | null;
  typing: boolean;
  onText: (t: string) => void;
  onLayout: (l: string) => void;
  onEnter: (on: boolean) => void;
  onSend: () => void;
  onStop: () => void;
  onRetry: () => void;
  onClose: () => void;
}

export function SendTextView(p: SendTextViewProps) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // After the dialog put the focus on its first button.
    const id = window.setTimeout(() => field.current?.focus({ preventScroll: true }), 0);
    return () => window.clearTimeout(id);
  }, []);

  const chosen = p.setup?.layouts.find((l) => l.id === p.layout);
  const bad = p.setup && chosen ? cantType(p.text, chosen) : [];
  const max = p.setup?.max_chars ?? 0;
  const tooLong = max > 0 && [...p.text].length > max;
  const ready = !!p.setup && !p.setup.err && !!chosen && p.text !== "" && bad.length === 0 && !tooLong && !p.typing;
  const problem = tooLong
    ? tr("send_text_too_long", { max, count: [...p.text].length }, "At most {max} characters. This is {count}.")
    : bad.length > 0
      ? tr(
          "send_text_cant",
          { chars: bad.slice(0, SHOW_BAD).map(showChar).join(" ") + (bad.length > SHOW_BAD ? " …" : "") },
          "This keyboard type can't type: {chars}. Take them out to send the rest.",
        )
      : null;
  const s = p.state;
  const code = s?.state === "failed" ? (s.err ?? "engine") : p.error;
  const part = (s?.state === "failed" || s?.state === "stopped") && s.typed > 0;

  return (
    <Modal
      open
      onClose={p.onClose}
      variant="sheet"
      title={tr("send_text_title", undefined, "Send text to the PS5")}
      titleIcon={<Keyboard size={16} aria-hidden />}
      // A line half typed is not lost to a press beside the dialog.
      closeOnScrim={p.text === "" && !p.typing}
      footer={
        p.typing ? (
          <Button variant="secondary" leftIcon={<Square size={13} />} onClick={p.onStop} data-testid="send-text-stop">
            {tr("rp_stop", undefined, "Stop")}
          </Button>
        ) : (
          <Button
            variant="primary"
            leftIcon={<Send size={14} />}
            disabled={!ready}
            onClick={p.onSend}
            data-testid="send-text-send"
          >
            {tr("room_chat_send", undefined, "Send")}
          </Button>
        )
      }
    >
      <div className="space-y-4" data-testid="send-text">
        <p className="text-sm text-[var(--color-muted)]">
          {tr(
            "send_text_intro",
            { name: p.name },
            "On {name}, open the text field on the TV first. Your text is typed where the cursor is. It isn't saved.",
          )}
        </p>
        <div>
          <textarea
            ref={field}
            rows={2}
            value={p.text}
            disabled={p.typing}
            onChange={(e) => p.onText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (ready) p.onSend();
            }}
            enterKeyHint="send"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            dir="ltr"
            aria-label={tr("send_text_field", undefined, "Text to type")}
            placeholder={tr("send_text_placeholder", undefined, "An address, a path, a search word…")}
            aria-invalid={problem ? "true" : undefined}
            aria-describedby={problem ? "send-text-problem" : undefined}
            className="input w-full resize-none"
            data-testid="send-text-field"
          />
          {problem ? (
            <p id="send-text-problem" role="alert" className="mt-1 break-words text-xs text-[var(--color-bad)]" data-testid="send-text-problem">
              {problem}
            </p>
          ) : null}
        </div>
        {p.setup ? (
          <Select
            label={tr("send_text_layout", undefined, "Keyboard type set on the PS5")}
            hint={
              (p.setup.ps5_layout
                ? `${tr("send_text_layout_read", { layout: layoutName(p.setup.ps5_layout, lang) }, "The PS5 says: {layout}.")} `
                : "") +
              tr(
                "send_text_layout_hint",
                undefined,
                "It has to match Settings › Accessories › Keyboard on the PS5, or symbols like @ and / come out as others.",
              ) +
              (p.layout === "ja"
                ? ` ${tr("send_text_layout_ja", undefined, "Switch the PS5's Japanese input to plain letters first.")}`
                : "")
            }
            value={p.layout}
            disabled={p.typing}
            onChange={(e) => p.onLayout(e.currentTarget.value)}
            options={[
              ...(p.layout ? [] : [{ value: "", label: tr("dump_computer_choose", undefined, "Choose…") }]),
              ...p.setup.layouts.map((l) => ({ value: l.id, label: layoutName(l.id, lang) })),
            ]}
            data-testid="send-text-layout"
          />
        ) : null}
        <Checkbox
          checked={p.enter}
          disabled={p.typing}
          onChange={p.onEnter}
          label={tr("send_text_enter", undefined, "Press Enter afterwards")}
        />
        {p.typing && s ? (
          <ProgressBar
            value={s.total > 0 && s.state === "typing" ? s.typed / s.total : null}
            label={tr("send_text_title", undefined, "Send text to the PS5")}
          />
        ) : null}
        <div role="status" className="space-y-2 text-sm empty:hidden" data-testid="send-text-status">
          {p.typing ? (
            <p>
              {s?.state === "typing"
                ? tr("send_text_progress", { typed: s.typed, total: s.total }, "{typed} of {total} characters typed")
                : tr("rp_kbm_starting", undefined, "Starting keyboard & mouse on the PS5…")}
            </p>
          ) : (
            <>
              {code ? <p className="text-[var(--color-bad)]">{sendTextErrorText(tr, code)}</p> : null}
              {s?.state === "done" ? (
                <p className="text-[var(--color-good)]">
                  {tr("send_text_done", undefined, "Typed. Check it on the TV.")}
                </p>
              ) : null}
              {s && (s.state === "stopped" || part) ? (
                <p>
                  {tr(
                    "send_text_part",
                    { typed: s.typed, total: s.total },
                    "Stopped after {typed} of {total} characters. Clear the field on the TV before you send it again.",
                  )}
                </p>
              ) : null}
              {code && !s ? (
                <Button size="sm" variant="secondary" onClick={p.onRetry} data-testid="send-text-retry">
                  {tr("games_retry", undefined, "Try again")}
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
