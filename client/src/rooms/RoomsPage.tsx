import { useMemo, useState } from "react";
import { LayoutGrid } from "lucide-react";

import { RoomsBrowserCore, Sheet } from "../components/RoomsBrowserCore";
import { usePageNotice } from "../join/PageNotice";
import { roomFragment } from "../join/roomFragment";
import { DEFAULT_HUB, SITE } from "../join/ps5Handoff";
import { formatCode, joinAppLink, parseJoinLink } from "../lib/joinProtocol";
import { findRoom, roomCodeOf } from "../lib/room/roomCode";
import { ownRegion } from "../lib/room/regions";
import { APP_VERSION } from "../lib/room/version";
import type { RoomCard } from "../lib/room/rooms";
import { choosePageLang } from "../join/pageLangChoice";
import { LANGUAGE_LIST } from "../lib/languageNames";
import { useTr } from "../state/lang";

/** A PS5's own browser: it can't play from a web page; PS5Upload Play can. */
export function onPs5Browser(ua: string): boolean {
  return /PlayStation 5/i.test(ua);
}

/** A room to open: a card from the list, or the room the hub found by its code (no card). */
type PickedRoom = Pick<RoomCard, "name" | "room" | "host" | "tag" | "pw"> & Partial<Pick<RoomCard, "viewersMax">> & { code?: string };

/** Where a card's room goes: this site's join page with the room in the fragment. */
export function joinUrl(
  card: Pick<RoomCard, "room" | "host" | "tag" | "pw"> & Partial<Pick<RoomCard, "viewersMax">> & { code?: string },
  hub: string,
  base: string = SITE,
  watch = false,
): string {
  // A room that takes viewers says so to the join page ("Ask to watch" is offered there too);
  // `watch`: that is what was picked here.
  const w = (card.viewersMax ?? 0) > 0 ? { watch: watch ? ("go" as const) : ("ask" as const) } : {};
  const code = card.code ? { code: card.code } : {};
  return `${base}/join/${roomFragment({ lobby: card.room, hub, host: card.host, tag: card.tag, pw: card.pw, via: "rooms", ...w, ...code })}`;
}

/** "Join with a code/link" on the website: a link opens; a code is looked up on the hub
 *  (ROOM_CODES.md) and its room gets the same three ways in as a card. */
function CodeSheet({ source, onRoom, onClose }: { source: { base: string; viaEngine: boolean }; onRoom: (r: PickedRoom) => void; onClose: () => void }) {
  const tr = useTr();
  const [text, setText] = useState("");
  const [miss, setMiss] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    const link = parseJoinLink(text);
    if (link) return void location.assign(/^[a-z][a-z0-9+.-]*:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`);
    const code = roomCodeOf(text);
    if (!code) return setMiss(tr("join_bad_link_v2", undefined, "That isn't a Play Room invite link."));
    setBusy(true);
    const a = await findRoom(source, code).finally(() => setBusy(false));
    if (a.kind === "found") {
      const r = a.room;
      return onRoom({ name: formatCode(code), room: r.lobby, host: "", tag: "", pw: r.pw, viewersMax: r.viewersMax, code });
    }
    setMiss(
      a.kind === "busy"
        ? tr("join_refused_slow_down", undefined, "Too many wrong codes. Wait a minute, then try again.")
        : a.kind === "unreachable"
          ? tr("try_again", undefined, "Try again in a moment.")
          : tr("join_code_no_room", undefined, "No open room has that code. Check it with your friend."),
    );
  };
  return (
    <Sheet dark onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && text.trim()) void go();
        }}
        data-testid="rooms-code-sheet"
      >
        <h2 className="text-base font-semibold">{tr("rooms_code_link", undefined, "Join with a code/link")}</h2>
        <input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setMiss(null);
          }}
          aria-label={tr("rooms_code_link", undefined, "Join with a code/link")}
          placeholder="K7P-2Q9"
          autoCapitalize="characters"
          autoComplete="off"
          className="block w-full rounded-lg border border-white/15 bg-black px-3 py-2 font-mono text-base text-white outline-none focus:border-white/50"
          data-testid="rooms-code-input"
        />
        {miss && (
          <p className="text-xs text-amber-400" role="alert" data-testid="rooms-code-miss">
            {miss}
          </p>
        )}
        <button
          type="submit"
          disabled={busy || !text.trim()}
          className="w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black disabled:opacity-40"
          data-testid="rooms-code-go"
        >
          {tr("join_button", undefined, "Join")}
        </button>
      </form>
    </Sheet>
  );
}

/**
 * The website's Rooms page: the list (RoomsBrowserCore) and, for a room, the three ways in:
 * Join in this browser, Play on my PS5 (the PS5 scanned on this phone, the join page's own
 * hand-off), Open in PS5Upload.
 */
export function RoomsPage() {
  const tr = useTr();
  const notice = usePageNotice();
  const [pick, setPick] = useState<{ card: PickedRoom; watch: boolean } | null>(null);
  const [codeOpen, setCodeOpen] = useState(false);
  const me = useMemo(() => ownRegion(), []);
  const hub = DEFAULT_HUB;
  // One object for the page's life: a new one each draw read the list again on every draw of
  // this page (opening the notice, picking a room).
  const source = useMemo(() => ({ base: `https://${hub}`, viaEngine: false }), [hub]);
  const ps5 = typeof navigator !== "undefined" && onPs5Browser(navigator.userAgent);
  const [first, setFirst] = useState(() => {
    try {
      return localStorage.getItem("ps5upload.rooms.seen") !== "1";
    } catch {
      return false;
    }
  });
  return (
    // Clear of a notch and the home bar: saved to a Home Screen the page runs edge to edge.
    <div
      className="min-h-[100dvh] bg-black pb-[max(1.5rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[max(1rem,env(safe-area-inset-top))] text-white"
      data-join-ui=""
    >
      <div className="mx-auto max-w-2xl space-y-4">
        <header className="space-y-2">
          {/* The logo and the name: whose page this is, and the way back to the site (it is
              reached from its menu, "Find a room", or from a shared link). */}
          <div className="flex items-center justify-between gap-3">
            <a href="../" className="flex min-h-11 shrink-0 items-center gap-2.5 text-base font-semibold tracking-[-0.02em]" data-testid="rooms-home">
              <img src="../assets/logo.png" alt="" width={32} height={32} className="h-8 w-8 shrink-0 rounded-lg" />
              <span className="whitespace-nowrap">PS5Upload</span>
            </a>
            {/* Every language the apps have; the site's own choice is used when one was made there. */}
            <select
              className="min-h-11 min-w-0 max-w-[11rem] shrink rounded-lg border border-white/15 bg-black px-2 text-sm text-white"
              aria-label={tr("room_language", undefined, "Language")}
              value={typeof document === "undefined" ? "en" : document.documentElement.lang || "en"}
              onChange={(e) => choosePageLang(e.target.value)}
              data-testid="rooms-lang"
            >
              {LANGUAGE_LIST.map((l) => (
                <option key={l.code} value={l.code} lang={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <LayoutGrid size={20} aria-hidden />
            {tr("rooms_title", undefined, "Rooms")}
          </h1>
          {/* The first-visit box below says the same in its own words: one of them at a time. */}
          {!first && <p className="text-sm text-white/60">{tr("rooms_page_intro", undefined, "Open Play Rooms you can ask to join. The host decides who plays.")}</p>}
        </header>
        {first && (
          <div className="flex items-start gap-3 rounded-lg bg-white/10 p-3 text-sm" data-testid="rooms-first-run">
            <p className="flex-1">{tr("rooms_first_run", undefined, "Rooms are open games you can ask to join. The host decides who plays.")}</p>
            <button
              type="button"
              className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-black"
              onClick={() => {
                try {
                  localStorage.setItem("ps5upload.rooms.seen", "1");
                } catch {
                  // Shown again next time: harmless.
                }
                setFirst(false);
              }}
            >
              {tr("rooms_got_it", undefined, "Got it")}
            </button>
          </div>
        )}
        {ps5 ? (
          <p className="rounded-lg bg-white/10 p-4 text-sm" data-testid="rooms-on-ps5">
            {tr(
              "rooms_on_ps5",
              undefined,
              "On a PS5? Play on the TV with PS5Upload Play: install it from ProsperoStore or from PS5Upload, open it and pick Join. The same rooms are there.",
            )}
          </p>
        ) : (
          <RoomsBrowserCore
            dark
            source={source}
            me={me}
            version={APP_VERSION}
            defaultName=""
            knockForm={false}
            ensureNotice={notice.ask}
            onJoin={(card, k) => setPick({ card, watch: k.watch })}
            onCode={() => setCodeOpen(true)}
            emptyExtra={
              <a href="../#download" className="rounded-full bg-white px-2.5 py-1 text-xs text-black" data-testid="rooms-host-own">
                {tr("rooms_host_own", undefined, "Want to host? Get PS5Upload")}
              </a>
            }
          />
        )}
        <button type="button" className="text-xs text-white/60 underline" onClick={notice.show} data-testid="room-rules">
          {tr("room_notice_link", undefined, "Rules & responsibility")}
        </button>
        <p className="text-[11px] leading-snug text-white/40" data-testid="rooms-legal">
          {tr(
            "join_legal",
            undefined,
            "PS5Upload is free, unofficial and not affiliated with Sony. You're responsible for what you say and do while you play.",
          )}
        </p>
      </div>
      {pick && (
        <Sheet dark onClose={() => setPick(null)}>
          <div className="space-y-3" data-testid="rooms-ways">
            <h2 className="text-base font-semibold">{pick.card.name}</h2>
            <a
              href={joinUrl(pick.card, hub, location.origin, pick.watch)}
              className="block w-full rounded-full bg-white py-2.5 text-center text-sm font-semibold text-black"
              data-testid="rooms-join-browser"
              data-watch={pick.watch ? "1" : undefined}
            >
              {pick.watch ? tr("rooms_watch_browser", undefined, "Watch in this browser") : tr("rooms_join_browser", undefined, "Join in this browser")}
            </a>
            {/* Watching has no controller to hand to a PS5: that way in is for playing. */}
            {!pick.watch && (
              <a
                href={`${location.origin}/join/#play=${encodeURIComponent(joinUrl(pick.card, hub, location.origin))}`}
                className="block w-full rounded-full bg-white/15 py-2.5 text-center text-sm"
                data-testid="rooms-join-ps5"
              >
                {tr("join_ps5_play", undefined, "Play on my PS5")}
              </a>
            )}
            <a
              href={joinAppLink(joinUrl(pick.card, hub, location.origin, pick.watch))}
              className="block w-full rounded-full bg-white/15 py-2.5 text-center text-sm"
              data-testid="rooms-join-app"
            >
              {tr("rooms_open_app", undefined, "Open in PS5Upload")}
            </a>
          </div>
        </Sheet>
      )}
      {codeOpen && (
        <CodeSheet
          source={source}
          onClose={() => setCodeOpen(false)}
          onRoom={(r) => {
            setCodeOpen(false);
            // The responsibility notice first, as for a card (design 7B).
            void notice.ask().then((ok) => ok && setPick({ card: r, watch: false }));
          }}
        />
      )}
      {notice.sheet}
    </div>
  );
}
