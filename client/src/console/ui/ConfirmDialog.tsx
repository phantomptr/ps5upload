import { useEffect, useRef, type ReactNode } from "react";
import { focusElement, onNavAction, type NavAction } from "../nav";
import { t } from "../strings";
import { useBackLevel } from "../backHistory";
import { focusLost, useModalFocus } from "./restoreFocus";
import { refreshRoom, roomWarning, useRoom } from "../room/room";

/** While friends play in a Play Room on this console: who, and that this ends it for them too. */
function RoomWarning() {
  const room = useRoom(false);
  // Read now: the dialog must name whoever plays at this moment, not ten seconds ago.
  useEffect(() => {
    void refreshRoom();
  }, []);
  const text = roomWarning(room);
  return text ? (
    <p className="cw-msg is-error" role="alert" data-room-warning>
      {text}
    </p>
  ) : null;
}

/**
 * The dialog's controller handling: ○ is "no". Every other action is swallowed
 * while it is open (the page behind never sees them anyway: nav.ts scopes
 * handlers to the open modal).
 */
export function dialogNavHandler(onCancel: () => void): (action: NavAction) => boolean {
  return (action) => {
    if (action === "back") onCancel();
    return true;
  };
}

/**
 * "Are you sure?" for anything that cannot be undone: close a game, cancel a
 * task, delete. A nav modal: the D-pad stays inside it,
 * focus starts on the safe choice (listed first), ○ closes it, and focus goes
 * back where it was when it closes (restoreFocus: a neighbour if that is gone).
 */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  cancelLabel,
  danger,
  busy,
  error,
  altLabel,
  onAlt,
  onConfirm,
  onCancel,
  roomNotice,
  lead,
  leadKey = "",
  focusLead = true,
  children,
}: {
  /** A better way to say yes than the confirm button: buttons put first, the first of them
   *  [data-dialog-lead]. They may come and go while the dialog is open; `leadKey` ("" for none) names
   *  the ones shown. With `focusLead` focus starts there, unless it was moved meanwhile. */
  lead?: ReactNode;
  leadKey?: string;
  focusLead?: boolean;
  /** More of the question, under the body (Install's Name on the PS5). */
  children?: ReactNode;
  /** The action ends the running game (close, stop): names the players of a Play Room here. */
  roomNotice?: boolean;
  title: string;
  body?: string;
  confirmLabel: string;
  /** Default: "Cancel". */
  cancelLabel?: string;
  /** The confirm button in the warning colour. */
  danger?: boolean;
  /** The action is running: a second ✕ does nothing. */
  busy?: boolean;
  /** Why the last try did not work, shown inside the dialog (it stays open to try again). */
  error?: string | null;
  /** A second way to say yes (Uninstall and delete), in the warning colour, after the confirm button. */
  altLabel?: string;
  onAlt?: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const safe = useRef<HTMLButtonElement>(null);

  // Focus starts on the safe choice; on close it goes back to the opener, or to
  // the row now in its place when the opener is gone (a deleted row).
  useModalFocus(safe);
  useEffect(() => {
    const first = focusLead ? root.current?.querySelector<HTMLElement>("[data-dialog-lead]") : null;
    const lost = focusLost();
    if (first && (lost || document.activeElement === safe.current)) focusElement(first);
    else if (lost && safe.current) focusElement(safe.current);
  }, [leadKey, focusLead]);
  // Open: the browser's Back (○) is "no".
  useBackLevel(true);

  useEffect(() => onNavAction(dialogNavHandler(onCancel), () => root.current), [onCancel]);

  return (
    <div className="cw-scrim">
      <div
        ref={root}
        className="cw-dialog cw-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="cw-dialog-title"
        aria-describedby={body ? "cw-dialog-body" : undefined}
        aria-busy={busy ? true : undefined}
        data-nav-modal
      >
        <div className="cw-confirm-body">
          <h2 id="cw-dialog-title">{title}</h2>
          {body ? <p id="cw-dialog-body">{body}</p> : null}
          {children}
          {roomNotice ? <RoomWarning /> : null}
        </div>
        {error ? (
          <p className="cw-field-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className={`cw-dialog-buttons${leadKey ? " has-lead" : ""}`}>
          {lead}
          <button
            ref={safe}
            type="button"
            className="cw-focusable cw-button cw-dialog-cancel"
            data-nav-default={leadKey && focusLead ? undefined : ""}
            onClick={onCancel}
          >
            <span>{cancelLabel ?? t("cw_dialog_cancel")}</span>
          </button>
          <button
            type="button"
            className={`cw-focusable cw-button ${danger ? "is-danger" : leadKey ? "" : "is-primary"}`}
            aria-busy={busy || undefined}
            onClick={() => {
              if (!busy) onConfirm();
            }}
          >
            <span>{confirmLabel}</span>
          </button>
          {altLabel && onAlt ? (
            <button
              type="button"
              className="cw-focusable cw-button is-danger"
              onClick={() => {
                if (!busy) onAlt();
              }}
            >
              <span>{altLabel}</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
