// "Play my year" on the screen: the slides one at a time over the whole app, and the same slides
// saved as one HTML file. Arrow keys, a swipe or the buttons move; Esc or system Back closes. On a
// TV and in TV mode up and down go between the buttons, left and right always turn the slides.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, X } from "lucide-react";
import { createPortal, flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { Spinner } from "../components/Spinner";
import { activateFocusTrap } from "../lib/focusTrap";
import { humanizeCaught } from "../lib/humanizeError";
import { saveFile } from "../lib/rpCapture";
import { tvModeFrameOn, tvNavActive } from "../lib/tvNav";
import { useScrollLock } from "../lib/useScrollLock";
import { useLangStore, useTr } from "../state/lang";
import { pushNotification } from "../state/notifications";
import { pictureOf } from "./art";
import { slideKey, slidesOf, type YearData } from "./model";
import { yearHtml } from "./yearHtml";
import { SlideFrame } from "./SlideFrame";
import { YearSlide, yearTitle, type Pictures } from "./YearSlide";
import css from "./yearSlides.css?inline";

const BUTTON =
  "pointer-events-auto inline-flex h-11 min-w-11 items-center justify-center gap-2 rounded-full border border-white/25 bg-[#0d0f1cd9] px-3 text-sm font-medium text-white hover:bg-[#30385af2] aria-disabled:cursor-default aria-disabled:opacity-45";

/** A swipe is this far sideways, and more sideways than up or down. */
const SWIPE_PX = 45;

/** `complete`: no more data is coming, so the file can be saved. `fileName`: without an ending. */
export function YearReview({
  data,
  complete,
  fileName,
  onClose,
}: {
  data: YearData;
  complete: boolean;
  fileName: string;
  onClose: () => void;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const rtl = lang === "ar" || lang === "fa";
  const slides = useMemo(() => slidesOf(data), [data]);
  // By key: a slide that arrives later (the trophies) must not move the one on show.
  const [shown, setShown] = useState("cover");
  const at = Math.max(0, slides.findIndex((s) => slideKey(s) === shown));
  const slide = slides[at];
  const stage = useRef<HTMLDivElement>(null);
  const show = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const { pictures, loaded } = usePictures(data);

  const go = useCallback(
    (to: number) => setShown(slideKey(slides[Math.min(slides.length - 1, Math.max(0, to))])),
    [slides],
  );

  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useScrollLock(true, stage);
  useEffect(() => {
    const before = document.activeElement;
    stage.current?.focus({ preventScroll: true });
    const release = activateFocusTrap(() => stage.current, window, {
      onEscape: (e) => {
        e.preventDefault();
        close.current();
      },
    });
    return () => {
      release();
      if (before instanceof HTMLElement) before.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const tv = tvNavActive() || tvModeFrameOn();
      const step: Record<string, number> = {
        ArrowRight: rtl ? -1 : 1,
        ArrowLeft: rtl ? 1 : -1,
        PageDown: 1,
        PageUp: -1,
        Home: -slides.length,
        End: slides.length,
        ...(tv ? {} : { ArrowDown: 1, ArrowUp: -1 }),
      };
      const by = step[e.key];
      if (by === undefined) return;
      // A slide taller than a small window scrolls with up and down first.
      const el = show.current;
      if (el && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        const room = by > 0 ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
        if (room > 1) {
          e.preventDefault();
          el.scrollBy({ top: by * el.clientHeight * 0.6 });
          return;
        }
      }
      e.preventDefault();
      go(at + by);
    };
    // Before the listener that moves focus with the arrows on a TV.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [at, go, rtl, slides.length]);

  const touch = useRef<{ x: number; y: number } | null>(null);

  async function save() {
    if (saving || !complete) return;
    setSaving(true);
    try {
      const all = await loaded;
      const html = yearHtml({
        title: yearTitle(data, tr),
        lang,
        dir: rtl ? "rtl" : "ltr",
        css,
        slides: markup(
          <>
            {slides.map((s) => (
              <YearSlide key={slideKey(s)} slide={s} data={data} pictures={all} tr={tr} lang={lang} />
            ))}
          </>,
        ),
      });
      const where = await saveFile(new Blob([html], { type: "text/html" }), `${fileName}.html`);
      pushNotification("success", tr("year_saved", undefined, "File saved"), where ? { body: where } : {});
    } catch (e) {
      pushNotification("error", tr("year_not_saved", undefined, "Couldn't save the file"), { body: humanizeCaught(e) });
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <div
      ref={stage}
      role="dialog"
      aria-modal="true"
      aria-label={yearTitle(data, tr)}
      tabIndex={-1}
      className="fixed inset-0 z-[65] overflow-hidden bg-[#0d0f1c] text-white outline-none"
      data-testid="year-review"
      onTouchStart={(e) => {
        const t = e.touches[0];
        touch.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
      }}
      onTouchEnd={(e) => {
        const from = touch.current;
        touch.current = null;
        if (!from) return;
        const dx = e.changedTouches[0].clientX - from.x;
        const dy = e.changedTouches[0].clientY - from.y;
        if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        go(at + (dx < 0 !== rtl ? 1 : -1));
      }}
    >
      <SlideFrame>
        <div ref={show} className="yr-show" key={slideKey(slide)} dir={rtl ? "rtl" : "ltr"} aria-live="polite" data-testid="year-slide">
          <YearSlide slide={slide} data={data} pictures={pictures} tr={tr} lang={lang} />
        </div>
      </SlideFrame>
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-end gap-2 px-4 pt-[calc(0.9rem+env(safe-area-inset-top))]">
        <button type="button" className={BUTTON} aria-disabled={saving || !complete} onClick={() => void save()} data-testid="year-save">
          {saving || !complete ? <Spinner size={16} /> : <Download size={16} aria-hidden />}
          {tr("year_save", undefined, "Save as HTML")}
        </button>
        <button type="button" className={BUTTON} onClick={onClose} aria-label={tr("close", undefined, "Close")} data-testid="year-close">
          <X size={18} aria-hidden />
        </button>
      </div>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center gap-2 px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]" data-testid="year-foot">
        <button type="button" className={BUTTON} aria-disabled={at === 0} onClick={() => go(at - 1)} aria-label={tr("year_prev", undefined, "Previous slide")}>
          <ChevronLeft size={20} className="rtl:rotate-180" aria-hidden />
        </button>
        <span className="min-w-[4.5rem] rounded-full bg-[#0d0f1cd9] px-2.5 py-1 text-center text-sm tabular-nums" data-testid="year-place">
          {tr("cap_position", { n: at + 1, total: slides.length }, "{n} of {total}")}
        </span>
        <button
          type="button"
          className={BUTTON}
          aria-disabled={at === slides.length - 1}
          onClick={() => go(at + 1)}
          aria-label={tr("year_next", undefined, "Next slide")}
        >
          <ChevronRight size={20} className="rtl:rotate-180" aria-hidden />
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** What React writes for `node`, as text. It escapes every name on the way. */
function markup(node: React.ReactNode): string {
  const at = document.createElement("div");
  const root = createRoot(at);
  flushSync(() => root.render(node));
  const html = at.innerHTML;
  root.unmount();
  return html;
}

/** The slides' pictures, loaded one after another and each once. `loaded`: all there will be. */
function usePictures(data: YearData): { pictures: Pictures; loaded: Promise<Pictures> } {
  const [pictures, setPictures] = useState<Pictures>({});
  const [games] = useState(() => data.top.slice(0, 5));
  const [done] = useState(() => {
    let resolve: (all: Pictures) => void = () => {};
    return { all: new Promise<Pictures>((r) => (resolve = r)), resolve: (all: Pictures) => resolve(all) };
  });
  useEffect(() => {
    let live = true;
    // What the first slide needs first.
    const wanted = [
      ...games.slice(0, 1).map((g) => ["back", g] as const),
      ...games.map((g) => ["cover", g] as const),
      ...games.slice(1).map((g) => ["back", g] as const),
    ];
    void (async () => {
      const all: Record<string, string> = {};
      // Not for a mount that is undone at once (React does that while developing).
      await Promise.resolve();
      if (!live) return;
      for (const [size, g] of wanted) {
        const src = await pictureOf(g[size], size);
        if (!live) return;
        if (!src) continue;
        all[`${size}-${g.id}`] = src;
        setPictures({ ...all });
      }
      done.resolve(all);
    })();
    return () => {
      live = false;
    };
  }, [games, done]);
  return { pictures, loaded: done.all };
}
