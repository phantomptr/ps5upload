// Full screen in a Tesla, offered honestly: what the page can do itself is tried and measured
// (join/tesla.ts `barGone`), and only then the way through YouTube, with the one thing the person
// must do there said first ("tap Go to Site"). Before a code is typed, on the car's home; in a
// game, from its Full screen button.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Expand, X } from "lucide-react";

import { useTr } from "../state/lang";
import { APP_VERSION } from "../lib/room/version";
import { barGone, noteTried, sizesNow, teslaFullscreen, teslaReturned, troubleLine, type Sizes } from "./tesla";
import { enterVideoFull, type VideoFull } from "./videoFull";

/** The three steps, as big as the place they're in. */
export function TeslaSteps({ className = "" }: { className?: string }) {
  const tr = useTr();
  const steps = [
    tr("car_bar_1", undefined, "Tap Full screen."),
    tr("car_bar_2", undefined, "On YouTube's page, tap Go to Site."),
    tr("car_bar_3", undefined, "You come back here in full screen."),
  ];
  return (
    <ol className={`space-y-2 ${className}`}>
      {steps.map((s, i) => (
        <li key={i} className="flex items-baseline gap-3">
          <span className="w-5 shrink-0 text-center font-semibold tabular-nums text-white/60">{i + 1}</span>
          <span className="min-w-0">{s}</span>
        </li>
      ))}
    </ol>
  );
}

/** What happened, small, for a photo. */
export function TeslaTrouble({ className = "" }: { className?: string }) {
  const tr = useTr();
  return (
    <details className={`text-white/60 ${className}`} data-testid="car-trouble">
      <summary className="inline-flex min-h-11 cursor-pointer items-center underline">{tr("car_trouble", undefined, "Having trouble?")}</summary>
      <p>{tr("car_trouble_body", undefined, "Take a photo of this line and send it with your report.")}</p>
      <p className="mt-1 break-words font-mono" dir="ltr" data-testid="car-trouble-line">
        {troubleLine(sizesNow(), teslaReturned(), APP_VERSION)}
      </p>
    </details>
  );
}

/** How long the car gets to change its bars before the page looks. */
export const SETTLE_MS = 700;
/** In the page's console, for a bug report. */
const note = (way: string, before: Sizes) => console.info(`[full] ${way}: before ${before.w}x${before.h}, ${troubleLine()}`);
const settle = () => new Promise<void>((r) => setTimeout(r, SETTLE_MS));

/**
 * A game's Full screen in a Tesla: the page's own, measured; then the picture's own (a real video),
 * measured; then the card with the way through YouTube. `onFull`: the page fills the window (or
 * not), `ask`: the page's own full screen.
 */
export function useTeslaFull(o: { picture: () => HTMLElement; ask: (on: boolean) => Promise<void>; onFull: (on: boolean) => void }): {
  go: () => Promise<void>;
  card: ReactNode;
} {
  const tr = useTr();
  // "refused": the browser wanted a fresh tap for the video; the card has one.
  const [card, setCard] = useState<null | "refused" | "still">(null);
  const opts = useRef(o);
  useEffect(() => {
    opts.current = o;
  });
  const video = useRef<VideoFull | null>(null);
  const tryVideo = useCallback(async (before: ReturnType<typeof sizesNow>) => {
    const { picture, onFull } = opts.current;
    noteTried("video");
    try {
      video.current = await enterVideoFull(picture(), () => {
        video.current = null;
        onFull(false);
      });
    } catch (e) {
      console.info(`[full] video: ${(e as Error)?.name ?? "?"} ${(e as Error)?.message ?? ""}`);
      return setCard((e as { name?: string } | null)?.name === "NotAllowedError" || e instanceof TypeError ? "refused" : "still");
    }
    onFull(true);
    setCard(null);
    await settle();
    note("video", before);
    if (video.current && barGone(sizesNow(), before) === false) {
      await video.current.exit();
      setCard("still");
    }
  }, []);
  const go = useCallback(async () => {
    const { ask, onFull } = opts.current;
    const before = sizesNow();
    setCard(null);
    noteTried("page");
    onFull(true);
    await ask(true);
    await settle();
    note("page", before);
    if (barGone(sizesNow(), before) !== false) return;
    await tryVideo(before);
    if (!video.current) {
      await ask(false);
      onFull(false);
    }
  }, [tryVideo]);
  const node = card ? (
    <div
      className="absolute inset-x-4 bottom-4 z-40 mx-auto max-w-xl space-y-4 rounded-3xl border border-white/10 bg-neutral-900/95 p-5 text-[20px] leading-snug text-white"
      role="dialog"
      aria-labelledby="tesla-full-title"
      data-testid="tesla-full"
      data-why={card}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-start gap-3">
        <h2 id="tesla-full-title" className="min-w-0 flex-1 text-[24px] font-semibold leading-tight">
          {tr("car_bar_still", undefined, "The address bar is still there")}
        </h2>
        <button
          type="button"
          className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl hover:bg-white/10"
          aria-label={tr("close", undefined, "Close")}
          onClick={() => setCard(null)}
          data-testid="tesla-full-close"
        >
          <X size={24} aria-hidden />
        </button>
      </div>
      {card === "refused" && (
        <button
          type="button"
          className="flex min-h-[64px] w-full items-center justify-center gap-3 rounded-2xl border border-white/25 px-5 font-medium hover:bg-white/10"
          onClick={() => void tryVideo(sizesNow())}
          data-testid="tesla-full-video"
        >
          {tr("car_bar_video", undefined, "Show only the picture")}
        </button>
      )}
      <TeslaSteps className="text-white/85" />
      <button
        type="button"
        className="flex min-h-[64px] w-full items-center justify-center gap-3 rounded-2xl bg-white px-5 font-semibold text-black"
        autoFocus
        onClick={() => {
          noteTried("youtube");
          teslaFullscreen();
        }}
        data-testid="tesla-full-go"
      >
        <Expand size={22} aria-hidden />
        {tr("pad_fill", undefined, "Full screen")}
      </button>
      <p className="text-[16px] text-white/60">{tr("car_bar_park", undefined, "The car must be in Park.")}</p>
      <TeslaTrouble className="text-[14px]" />
    </div>
  ) : null;
  return { go, card: node };
}
