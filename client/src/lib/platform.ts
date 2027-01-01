// Lightweight platform detection for gating mobile-specific behavior.
//
// Dependency-free (reads navigator.userAgent) so it works inside the
// Tauri webview and in jsdom unit tests without pulling the Tauri OS
// plugin. Mirrors lib/diagnosticBundle.ts, which already reads
// navigator.userAgent the same defensive way.
//
// Used to branch file/folder pickers: desktop uses native dialogs that
// return real paths; Android's scoped storage can't, so we open an
// in-app browser backed by real-path commands instead.
//
// v5 extensions (§18.1 of v5-mobile-design.md): formFactor(),
// inputMode(), responsiveTier(), and useResponsiveTier() hook. These
// gate layout decisions (bottom nav vs left rail, touch targets, dual
// pane, modal sizing) independently of isMobile().

import { useSyncExternalStore } from "react";

function ua(): string {
  if (typeof navigator === "undefined") return "";
  return navigator.userAgent || "";
}

export function isAndroid(): boolean {
  return /android/i.test(ua());
}

/** A PlayStation Portal: Android under its board's name, with a build named after its firmware
 *  ("Android 13; Bengal for arm64 Build/7.3.0-..."). Its system parts have gaps of their own:
 *  coming back from picture in picture never works, and opening a drop-down list closes the app
 *  (#1358). */
export function isPlayStationPortal(): boolean {
  return isAndroid() && /Bengal for arm64 Build\/\d+\.\d+\.\d+-/i.test(ua());
}

export function isWindows(): boolean {
  return /windows/i.test(ua());
}

/** A macOS or Linux desktop: where the app's own machine can attach a disk
 *  image with the OS tools (hdiutil, udisksctl). */
export function isMacOrLinuxDesktop(): boolean {
  return !isAndroid() && !isIOS() && !isWindows();
}

/** A Linux desktop (not Android): its webview plays video through the system's GStreamer. */
export function isLinuxDesktop(): boolean {
  return /linux/i.test(ua()) && !isAndroid();
}

export function isIOS(): boolean {
  const s = ua();
  // iPadOS 13+ reports as Mac; the touch-points check disambiguates.
  return (
    /iphone|ipad|ipod/i.test(s) ||
    (/Macintosh/.test(s) &&
      typeof navigator !== "undefined" &&
      (navigator as Navigator & { maxTouchPoints?: number }).maxTouchPoints !==
        undefined &&
      ((navigator as Navigator & { maxTouchPoints?: number }).maxTouchPoints ??
        0) > 1)
  );
}

/** A file input's `accept` for file types an iPhone or iPad does not know (.elf, .pkg, ...): Safari
 *  greys out every file there when a page asks for them, so none is asked for. */
export function acceptFiles(types: string): string | undefined {
  return isIOS() ? undefined : types;
}

export function isMobile(): boolean {
  return isAndroid() || isIOS();
}

// ── v5 platform extensions ──────────────────────────────────────────────

export type ResponsiveTier = "xs" | "sm" | "md" | "lg" | "xl";

/** Responsive layout tier based on viewport width. Per v5-mobile-design
 *  §2.1 breakpoints (Tailwind-aligned). xs < 480, sm 480-767, md
 *  768-1023, lg 1024-1535, xl >= 1536. */
export function responsiveTier(): ResponsiveTier {
  const w = typeof window === "undefined" ? 1280 : window.innerWidth;
  if (w < 480) return "xs";
  if (w < 768) return "sm";
  if (w < 1024) return "md";
  if (w < 1536) return "lg";
  return "xl";
}

// ── useResponsiveTier() — reactive hook ─────────────────────────────────

/** Cache of matchMedia listeners so multiple components sharing the same
 *  breakpoint boundary don't each register redundant listeners. */
const tierQueries: Record<string, MediaQueryList> = {};

function getTierQuery(boundary: string): MediaQueryList | null {
  if (typeof window === "undefined" || !window.matchMedia) return null;
  if (!tierQueries[boundary]) {
    tierQueries[boundary] = window.matchMedia(boundary);
  }
  return tierQueries[boundary];
}

/** Subscribe to ALL breakpoint boundaries. A single resize crossing any
 *  boundary triggers a re-render of every useResponsiveTier() consumer.
 *  Returns the current ResponsiveTier. Uses useSyncExternalStore (React
 *  18 idiomatic for external mutable state). */
function subscribeTier(callback: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const boundaries = [
    "(max-width: 479.98px)",
    "(min-width: 480px) and (max-width: 767.98px)",
    "(min-width: 768px) and (max-width: 1023.98px)",
    "(min-width: 1024px) and (max-width: 1535.98px)",
    "(min-width: 1536px)",
  ];
  const cleanups: (() => void)[] = [];
  for (const b of boundaries) {
    const mql = getTierQuery(b);
    if (!mql) continue;
    mql.addEventListener("change", callback);
    cleanups.push(() => mql.removeEventListener("change", callback));
  }
  // Also listen to visualViewport resize for foldable/multi-window
  // accuracy (v5-mobile-design §2.4).
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", callback);
    cleanups.push(() =>
      window.visualViewport?.removeEventListener("resize", callback),
    );
  }
  return () => {
    for (const c of cleanups) c();
  };
}

function readTier(): ResponsiveTier {
  return responsiveTier();
}

function readTierSnapshot(): ResponsiveTier {
  return readTier();
}

/** React hook that returns the current ResponsiveTier and re-renders the
 *  component when the tier changes. SSR/test-safe: returns "lg" when
 *  window is undefined. */
export function useResponsiveTier(): ResponsiveTier {
  return useSyncExternalStore(
    subscribeTier,
    readTierSnapshot,
    () => "lg" as ResponsiveTier, // server snapshot
  );
}
