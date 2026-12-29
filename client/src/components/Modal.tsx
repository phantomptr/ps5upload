import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

import { useTr } from "../state/lang";
import { activateFocusTrap } from "../lib/focusTrap";
import { useScrollLock } from "../lib/useScrollLock";

/**
 * Shared modal chrome — scrim + centered panel, Escape-to-close,
 * click-scrim-to-close, focus trap + restore, and aria wiring.
 *
 * Before this, every screen rolled its own `fixed inset-0 … bg-black/NN`
 * overlay; most handled none of Escape / focus management / aria, and the
 * scrim opacity jittered between screens. Routing them all through this one
 * component makes modals behave consistently and accessibly. The confirm/
 * alert/prompt hooks in ConfirmDialog keep their own (imperative) copy of the
 * same pattern — this is for the declarative, conditionally-rendered modals.
 *
 * Usage:
 *   {showThing && (
 *     <Modal open onClose={() => setShowThing(false)} title="Thing" size="lg">
 *       …body…
 *     </Modal>
 *   )}
 */
const SIZES = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-xl",
  xl: "max-w-3xl",
  full: "max-w-full",
} as const;

export function Modal({
  open,
  onClose,
  title,
  titleIcon,
  children,
  footer,
  size = "md",
  variant = "center",
  closeOnScrim = true,
  role = "dialog",
  onTop = false,
  ariaLabel,
  panelClassName = "",
  bodyClassName = "px-4 py-4 sm:px-6",
}: {
  open: boolean;
  onClose: () => void;
  /** Header title. When set, the header renders with a close button. */
  title?: ReactNode;
  titleIcon?: ReactNode;
  children: ReactNode;
  /** Optional footer row (buttons), rendered with a top border. */
  footer?: ReactNode;
  size?: keyof typeof SIZES;
  /** "center" (default) centers the panel. "sheet" renders as a bottom
   *  sheet on mobile (≤640px) and centers on desktop — useful for
   *  modals that need to feel native on touch. */
  variant?: "center" | "sheet";
  /** Whether clicking the backdrop closes the modal. Default true. */
  closeOnScrim?: boolean;
  role?: "dialog" | "alertdialog";
  /** Above everything, a full-screen stream (z 200) too: for what can't wait until it is closed. */
  onTop?: boolean;
  /** aria-label for modals with no visible title. */
  ariaLabel?: string;
  panelClassName?: string;
  /** The body's inner spacing. By default in line with the header and the footer (narrower on a
   *  phone), so a dialog that says nothing doesn't have its text against the edge (#1413). Pass ""
   *  for a body that pads itself or reaches the edges on purpose. */
  bodyClassName?: string;
}) {
  const tr = useTr();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  // Callers usually pass an inline arrow; reading it through a ref keeps the
  // effect below from re-running (and re-grabbing focus) on every render.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Lock background scroll while open so a wheel/touch over the scrim can't
  // scroll the page behind it (this modal renders inline, so its scrim's
  // ancestor is the scrollable screen container).
  useScrollLock(open, panelRef);

  // Escape-to-close + focus capture/restore. Both gated on `open` so a
  // closed modal adds no listeners and doesn't fight for focus.
  useEffect(() => {
    if (!open) return;
    if (typeof document !== "undefined") {
      const active = document.activeElement;
      previousFocusRef.current = active instanceof HTMLElement ? active : null;
    }
    // Move focus into the panel so keyboard/screen-reader users land inside
    // the modal rather than staying on the now-inert trigger behind it.
    queueMicrotask(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = panel.querySelector<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      (focusable ?? panel).focus({ preventScroll: true });
    });
    // Tab stays inside the panel: without this it walked on into the controls
    // under the scrim (the status bar, the page's own buttons). Escape goes
    // through the same stack so a confirm opened over this modal closes alone.
    const releaseTrap = activateFocusTrap(() => panelRef.current, window, {
      onEscape: (e) => {
        e.preventDefault();
        onCloseRef.current();
      },
    });
    return () => {
      releaseTrap();
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && typeof document !== "undefined") {
        queueMicrotask(() => prev.focus({ preventScroll: true }));
      }
    };
  }, [open]);

  if (!open) return null;

  // Sheet variant: bottom-anchored on mobile, centered on ≥640px.
  const isSheet = variant === "sheet";
  const layer = onTop ? "z-[1000]" : "z-50";
  const wrapperCls = isSheet
    ? `anim-scrim scrim modal-safe-x fixed inset-0 ${layer} flex items-end justify-center sm:items-center sm:py-4`
    : `anim-scrim scrim modal-safe-x fixed inset-0 ${layer} flex items-center justify-center py-4`;
  const panelCls = isSheet
    ? `anim-sheet-up glass-float elev-3 flex max-h-[90dvh] w-full ${SIZES[size]} flex-col overflow-hidden rounded-t-[var(--radius-panel)] sm:rounded-[var(--radius-panel)] ${panelClassName}`
    : `anim-pop glass-float elev-3 flex max-h-[90dvh] w-full ${SIZES[size]} flex-col overflow-hidden rounded-[var(--radius-panel)] ${panelClassName}`;

  return (
    // z-50 is the modal layer. The confirm/alert/prompt dialogs (ConfirmDialog)
    // sit at z-[60] so a confirm opened from WITHIN a Modal (e.g. the Manage
    // PS5s delete) paints ON TOP of the panel instead of being hidden behind
    // it — previously both were z-50 and the wider panel occluded the confirm.
    <div
      className={wrapperCls}
      onClick={closeOnScrim ? onClose : undefined}
    >
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={!title ? ariaLabel : undefined}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className={panelCls}
      >
        {title && (
          <header className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] px-6 py-4">
            <h2
              id={titleId}
              className="flex min-w-0 items-center gap-2 text-base font-semibold leading-snug tracking-[-0.01em]"
            >
              {titleIcon}
              {/* A long title wraps to a second line instead of being cut off mid-word. */}
              <span className="line-clamp-2 min-w-0 break-words">{title}</span>
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={tr("close", undefined, "Close")}
              title={tr("close", undefined, "Close")}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] text-[var(--color-muted)] shadow-[var(--edge-highlight)] hover:text-[var(--color-text)]"
            >
              <X size={16} />
            </button>
          </header>
        )}
        <div className={`min-h-0 flex-1 overflow-y-auto ${bodyClassName}`}>
          {children}
        </div>
        {footer && (
          <footer className="flex items-center justify-end gap-2 border-t border-[var(--color-border)] px-6 py-4">
            {footer}
          </footer>
        )}
      </div>
    </div>
  );
}
