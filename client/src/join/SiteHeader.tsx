// The header the website's play pages share (/play, /me, /rooms): the mark (to /play), the three
// places, the language. Hidden while playing and in the car view. The pages are folders beside each
// other on the website and on a self-hosted hub, so every link is relative.

import type { ReactNode } from "react";

import { LANGUAGE_LIST } from "../lib/languageNames";
import { useTr } from "../state/lang";
import { choosePageLang } from "./pageLangChoice";

export type SitePage = "play" | "me" | "rooms";

export function LangPicker({ testId = "page-lang", className = "" }: { testId?: string; className?: string }) {
  const tr = useTr();
  return (
    <select
      className={`min-h-11 min-w-0 max-w-[9.5rem] rounded-lg border border-white/15 bg-black px-2 text-sm text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-white ${className}`}
      aria-label={tr("room_language", undefined, "Language")}
      value={typeof document === "undefined" ? "en" : document.documentElement.lang || "en"}
      onChange={(e) => choosePageLang(e.target.value)}
      data-testid={testId}
    >
      {LANGUAGE_LIST.map((l) => (
        <option key={l.code} value={l.code} lang={l.code}>
          {l.label}
        </option>
      ))}
    </select>
  );
}

export function SiteHeader({ page, langTestId, wide = true }: { page: SitePage; langTestId?: string; wide?: boolean }) {
  const tr = useTr();
  const links: Array<{ id: SitePage; href: string; label: string }> = [
    { id: "play", href: "../play/", label: tr("play_title", undefined, "Play") },
    { id: "me", href: "../me/", label: tr("me_title", undefined, "My PS5") },
    { id: "rooms", href: "../rooms/", label: tr("rooms_title", undefined, "Rooms") },
  ];
  return (
    <header className="border-b border-white/10 bg-black text-white" data-testid="site-header">
      <div
        className={`mx-auto flex flex-wrap items-center gap-x-4 gap-y-1 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 ${wide ? "max-w-6xl" : "max-w-2xl"}`}
      >
        <a
          href="../play/"
          className="order-1 flex min-h-11 shrink-0 items-center gap-2 rounded-lg font-semibold tracking-[-0.02em] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          data-testid="site-home"
        >
          <img src="../app-icon/icon-192.png" alt="" width={28} height={28} className="h-7 w-7 rounded-md" />
          PS5Upload
        </a>
        {/* On a phone the places take a line of their own: nothing is cut or hidden in a menu. */}
        <nav className="order-3 -mx-1 flex w-full min-w-0 gap-1 sm:order-2 sm:mx-0 sm:w-auto" aria-label={tr("site_nav", undefined, "Pages")}>
          {links.map((l) => (
            <a
              key={l.id}
              href={l.href}
              aria-current={l.id === page ? "page" : undefined}
              className={`flex min-h-11 flex-auto items-center justify-center whitespace-nowrap rounded-lg px-2 text-[15px] sm:px-3 font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-white sm:flex-none ${
                l.id === page ? "bg-white/15 text-white" : "text-white/75 hover:bg-white/10 hover:text-white"
              }`}
              data-testid={`site-nav-${l.id}`}
            >
              {l.label}
            </a>
          ))}
        </nav>
        <div className="order-2 ms-auto sm:order-3">
          <LangPicker {...(langTestId ? { testId: langTestId } : {})} />
        </div>
      </div>
    </header>
  );
}

/** A page with the header: the dark page, its width, the bottom inset. */
export function SitePageShell({ page, children, testId }: { page: SitePage; children: ReactNode; testId: string }) {
  return (
    <div className="min-h-[100dvh] bg-black text-white" data-join-ui="" data-testid={testId}>
      <SiteHeader page={page} />
      <main className="mx-auto w-full max-w-6xl pb-[max(2rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-5 sm:pt-8">
        {children}
      </main>
    </div>
  );
}
