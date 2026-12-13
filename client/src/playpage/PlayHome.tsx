import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { ArrowRight, Car, ChevronDown, Gamepad2, LayoutGrid, Loader2, Users } from "lucide-react";

import { handCode, readAnyCode, typedAnyCode } from "../join/anyCode";
import { hubHttpBase } from "../join/hubConfig";
import { usePageNotice } from "../join/PageNotice";
import { roomFragment } from "../join/roomFragment";
import { loadSelfDevice, type SelfDevice } from "../join/selfCode";
import { Ps5Rows } from "../join/Ps5Rows";
import { SitePageShell } from "../join/SiteHeader";
import { isTesla } from "../join/tesla";
import { fetchRoomsWhy, type RoomsSource } from "../lib/room/hubRooms";
import { roomArt, artImage } from "../lib/room/roomArt";
import { findRoom } from "../lib/room/roomCode";
import { DEFAULT_QUERY, type RoomCard } from "../lib/room/rooms";
import { useTr } from "../state/lang";

type Tr = ReturnType<typeof useTr>;

const FOCUS = "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white";
const PRIMARY = `inline-flex min-h-[52px] max-w-full items-center justify-center gap-2 rounded-xl bg-white px-6 text-[17px] font-semibold text-black disabled:opacity-40 ${FOCUS}`;
const SECOND = `inline-flex min-h-[44px] max-w-full items-center justify-center gap-2 rounded-xl border border-white/20 px-4 text-[15px] font-medium text-white hover:bg-white/10 disabled:opacity-40 ${FOCUS}`;
const CARD = "min-w-0 rounded-2xl border border-white/10 bg-neutral-900";

/** Where a room goes: the join page beside this one, the room in the fragment (no server sees it). */
export function roomHref(card: Pick<RoomCard, "room" | "host" | "tag" | "pw" | "viewersMax">, hub: string, code?: string): string {
  return `../join/${roomFragment({
    lobby: card.room,
    hub,
    host: card.host || null,
    tag: card.tag,
    pw: card.pw,
    via: "rooms",
    ...(card.viewersMax > 0 ? { watch: "ask" as const } : {}),
    ...(code ? { code } : {}),
  })}`;
}

/** Straight into the game on a remembered device (/me's page, `#start=<the engine's id of the PS5>`). */
export const minePlayHref = (consoleId: string | null): string => `../join/?go=me#start=${consoleId ?? "1"}`;

/** Your own PS5: the page's one primary action. */
export function MineCard({ dev }: { dev: SelfDevice | null }) {
  const tr = useTr();
  return (
    <section className={`${CARD} bg-gradient-to-br from-[#10284a] to-neutral-900 p-6 sm:p-8`} data-testid="play-mine" data-ready={dev ? "1" : "0"}>
      <Gamepad2 size={36} aria-hidden className="text-[#7cb8ff]" />
      <h1 className="mt-3 text-[28px] font-semibold leading-tight sm:text-[34px]">{tr("car_play_mine", undefined, "Play my PS5")}</h1>
      {dev ? (
        <div className="mt-5 space-y-3">
          <Ps5Rows dev={dev} href={minePlayHref} />
          <a href="../me/" className={`${SECOND} bg-black/20`} data-testid="play-mine-more">
            {tr("me_this_device", undefined, "This device")}
          </a>
        </div>
      ) : (
        <>
          <p className="mt-3 max-w-[40ch] text-[17px] leading-snug text-white/75" data-testid="play-mine-sub">
            {tr("ph_mine_new", undefined, "Play your own PS5 on this screen, as you. You need a code from PS5Upload at home.")}
          </p>
          <a href="../me/" className={`${PRIMARY} mt-6 w-full sm:w-auto sm:min-w-[14rem]`} data-testid="play-mine-code">
            {tr("ph_enter_code", undefined, "Enter my code")}
          </a>
        </>
      )}
    </section>
  );
}

/** A friend's room by its code, or their link; a code from home goes where it belongs. */
export function JoinCard({ source, hub }: { source: RoomsSource; hub: string }) {
  const tr = useTr();
  const id = useId();
  const [text, setText] = useState("");
  const [miss, setMiss] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    const none = tr("join_code_no_room", undefined, "No open room has that room code. Check it with your friend.");
    const any = readAnyCode(text);
    if (any.kind === "link") return location.assign(any.href);
    if (any.kind === "self") {
      handCode(any.code);
      return location.assign("../me/");
    }
    if (any.kind === "none") return setMiss(none);
    setBusy(true);
    const a = await findRoom(source, any.code).finally(() => setBusy(false));
    if (a.kind === "found") {
      const r = a.room;
      return location.assign(roomHref({ room: r.lobby, host: "", tag: "", pw: r.pw, viewersMax: r.viewersMax }, hub, any.code));
    }
    setMiss(
      a.kind === "busy"
        ? tr("join_refused_slow_down", undefined, "Too many wrong room codes. Wait a minute, then try again.")
        : a.kind === "unreachable"
          ? tr("try_again", undefined, "Try again in a moment.")
          : none,
    );
  };
  return (
    <section className={`${CARD} p-5 sm:p-6`} data-testid="play-join">
      <h2 className="flex items-center gap-2 text-[19px] font-semibold">
        <Users size={20} aria-hidden className="shrink-0 text-white/70" />
        {tr("car_join_room", undefined, "Join a room")}
      </h2>
      <form
        className="mt-3 flex flex-wrap gap-2"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && text.trim()) void go();
        }}
      >
        <input
          type="text"
          name="room-code"
          value={text}
          onChange={(e) => {
            setText(typedAnyCode(e.target.value));
            setMiss(null);
          }}
          aria-label={tr("rooms_code_field", undefined, "Room code or link")}
          aria-invalid={!!miss}
          aria-describedby={`${id}-hint`}
          placeholder="K7P-2Q9"
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          dir="ltr"
          className="block h-[52px] min-w-0 flex-[1_1_9rem] rounded-xl border border-white/20 bg-black px-4 font-mono text-[20px] tracking-[0.06em] text-white outline-none placeholder:text-white/35 focus:border-white"
          data-testid="play-join-code"
        />
        <button type="submit" disabled={busy || !text.trim()} className={`${SECOND} min-h-[52px] px-6`} data-testid="play-join-go">
          {busy && <Loader2 size={16} className="animate-spin" aria-hidden />}
          {tr("join_button", undefined, "Join")}
        </button>
      </form>
      <p id={`${id}-hint`} className={`mt-2 text-sm leading-snug ${miss ? "text-amber-300" : "text-white/65"}`} role={miss ? "alert" : undefined} data-testid="play-join-hint">
        {miss ?? tr("ph_join_hint", undefined, "Your friend's room code, or the link they sent you.")}
      </p>
    </section>
  );
}

/** How many players can still come in. */
export const freePlaces = (c: Pick<RoomCard, "inRoom" | "size">): number => Math.max(0, c.size - c.inRoom);

type Found = { kind: "loading" } | { kind: "off" } | { kind: "list"; rooms: RoomCard[]; n: string };

/** The open rooms: how many, and the first few with a place free. The list's own quiet rules
 *  (cached on the hub, one ask). Its height is kept while it loads. */
export function FindCard({ source, hub }: { source: RoomsSource; hub: string }) {
  const tr = useTr();
  const [found, setFound] = useState<Found>({ kind: "loading" });
  const [art, setArt] = useState<Record<string, string>>({});
  const [round, setRound] = useState(0);
  useEffect(() => {
    let alive = true;
    void fetchRoomsWhy(source, DEFAULT_QUERY, { tries: 1 }).then(({ list }) => {
      if (!alive) return;
      if (typeof list === "string") return setFound({ kind: "off" });
      const open = list.rooms.filter((r) => freePlaces(r) > 0).slice(0, 3);
      setFound({ kind: "list", rooms: open, n: list.next != null ? `${list.rooms.length}+` : String(list.rooms.length) });
      const ids = open.map((r) => r.art).filter((x): x is string => !!x);
      if (ids.length) void roomArt.load(source, ids).then((a) => alive && setArt(a));
    });
    return () => {
      alive = false;
    };
  }, [source, round]);
  const rooms = found.kind === "list" ? found.rooms : [];
  return (
    <section className={`${CARD} flex flex-col p-5 sm:p-6`} data-testid="play-find" data-state={found.kind === "list" ? String(rooms.length) : found.kind}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="flex min-w-0 items-center gap-2 text-[19px] font-semibold">
          <LayoutGrid size={20} aria-hidden className="shrink-0 self-center text-white/70" />
          {tr("noconsole_find_room", undefined, "Find a room")}
        </h2>
        <span className="shrink-0 text-sm tabular-nums text-white/65" data-testid="play-find-count">
          {found.kind === "list" && found.n !== "0" ? tr("ph_open_n", { n: found.n }, `${found.n} open now`) : ""}
        </span>
      </div>
      <div className="mt-3">
        {found.kind === "loading" ? (
          <ul aria-hidden className="space-y-2">
            {[0, 1, 2].map((i) => (
              <li key={i} className="h-[3.5rem] rounded-xl bg-white/5" />
            ))}
          </ul>
        ) : rooms.length > 0 ? (
          <ul className="space-y-2">
            {rooms.map((r) => (
              <RoomRow key={r.room} r={r} href={roomHref(r, hub)} art={r.art ? artImage(art[r.art]) : null} tr={tr} />
            ))}
          </ul>
        ) : (
          <p className="text-[15px] leading-snug text-white/65" role="status" data-testid="play-find-none">
            {found.kind === "off"
              ? tr("ph_rooms_off", undefined, "Rooms can't be reached right now. Your own PS5 and room codes may still work.")
              : tr("ph_rooms_none", undefined, "No public room has a free place right now.")}
          </p>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1">
      {found.kind !== "loading" && rooms.length === 0 && (
        <button
          type="button"
          className={SECOND}
          onClick={() => {
            setFound({ kind: "loading" });
            setRound((n) => n + 1);
          }}
          data-testid="play-find-again"
        >
          {tr("me_retry", undefined, "Try again")}
        </button>
      )}
      <a href="../rooms/" className={`inline-flex min-h-11 items-center gap-1.5 self-start rounded-lg text-[15px] font-medium text-white underline-offset-4 hover:underline ${FOCUS}`} data-testid="play-find-all">
        {tr("ph_all_rooms", undefined, "See all rooms")}
        <ArrowRight size={16} aria-hidden className="rtl:rotate-180" />
      </a>
      </div>
    </section>
  );
}

function RoomRow({ r, href, art, tr }: { r: RoomCard; href: string; art: string | null; tr: Tr }) {
  const n = freePlaces(r);
  return (
    <li>
      <a href={href} className={`flex h-[3.5rem] min-w-0 items-center gap-3 rounded-xl bg-white/5 px-2 hover:bg-white/10 ${FOCUS}`} data-testid="play-room">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/10 text-sm font-semibold text-white/60">
          {art ? <img src={art} alt="" className="h-full w-full object-cover" /> : (r.game?.title ?? r.name).slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span dir="auto" className="block truncate rtl:text-right text-[15px] font-medium">{r.name}</span>
          {r.game && <span dir="auto" className="block truncate rtl:text-right text-[13px] text-white/65">{r.game.title}</span>}
        </span>
        <span className="shrink-0 pe-1 text-[13px] tabular-nums text-white/75">
          {n === 1 ? tr("ph_free_1", undefined, "1 place free") : tr("ph_free_n", { n }, `${n} places free`)}
        </span>
      </a>
    </li>
  );
}

function Row({ icon, text, action, href, testId }: { icon: ReactNode; text: string; action: string; href: string; testId: string }) {
  return (
    <a href={href} className={`${CARD} flex min-h-[60px] flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3 hover:bg-neutral-800 ${FOCUS}`} data-testid={testId}>
      <span className="shrink-0 text-white/70">{icon}</span>
      <span className="min-w-0 flex-1 text-[15px] text-white/80">{text}</span>
      <span className="inline-flex items-center gap-1.5 text-[15px] font-medium">
        {action}
        <ArrowRight size={16} aria-hidden className="rtl:rotate-180" />
      </span>
    </a>
  );
}

const CAR_OFFER_KEY = "ps5upload.car.offer";

/** In a car's browser on another page: the car view, offered once, never forced. */
export function CarOffer() {
  const tr = useTr();
  const [show, setShow] = useState(() => {
    if (!isTesla()) return false;
    try {
      return localStorage.getItem(CAR_OFFER_KEY) !== "no";
    } catch {
      return true;
    }
  });
  if (!show) return null;
  return (
    <div className={`${CARD} mb-4 flex flex-wrap items-center gap-x-4 gap-y-3 bg-[#10284a] px-5 py-4`} data-testid="car-offer">
      <Car size={24} aria-hidden className="shrink-0" />
      <p className="min-w-[14rem] flex-1 text-[17px]">{tr("ph_car_offer", undefined, "The car view has bigger buttons and full screen.")}</p>
      <a href="../car/" className={`${PRIMARY} min-h-[56px]`} data-testid="car-offer-go">
        {tr("ph_car_open", undefined, "Open the car view")}
      </a>
      <button
        type="button"
        className={`${SECOND} min-h-[56px]`}
        onClick={() => {
          try {
            localStorage.setItem(CAR_OFFER_KEY, "no");
          } catch {
            // Offered again next time: harmless.
          }
          setShow(false);
        }}
        data-testid="car-offer-no"
      >
        {tr("me_remember_no", undefined, "Not now")}
      </button>
    </div>
  );
}

export function PlayHome({ hub }: { hub: string }) {
  const tr = useTr();
  const notice = usePageNotice();
  const source = useMemo<RoomsSource>(() => ({ base: hubHttpBase(hub, location), viaEngine: false }), [hub]);
  const [dev, setDev] = useState(() => loadSelfDevice());
  // Back from /me after Forget (or Remember), drawn from the browser's kept copy of this page.
  useEffect(() => {
    const read = () => setDev(loadSelfDevice());
    window.addEventListener("pageshow", read);
    return () => window.removeEventListener("pageshow", read);
  }, []);
  const own = location.origin !== "https://ps5upload.phantomptr.com";
  const get = own ? "https://ps5upload.phantomptr.com/" : "../";
  const steps = [
    tr("ph_how_1", undefined, "At home, set up Play once in PS5Upload on a computer."),
    tr("ph_how_2", undefined, "Open Play there, choose Another device and press Get a code."),
    tr("ph_how_3", undefined, "Enter the code here. Choose Remember, and next time this device goes straight in."),
  ];
  return (
    <SitePageShell page="play" testId="play-home">
      <CarOffer />
      {/* On a wide screen two columns (a card is as tall as what it says), in the order of use
          for the keyboard and on a phone too. */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:grid-rows-[auto_auto_1fr] lg:items-start">
        <MineCard dev={dev} />
        <div className="grid min-w-0 gap-4 lg:col-start-2 lg:row-span-3 lg:row-start-1">
          <JoinCard source={source} hub={hub} />
          <FindCard source={source} hub={hub} />
        </div>
        <Row icon={<Car size={20} aria-hidden />} text={tr("ph_in_a_car", undefined, "In a car?")} action={tr("ph_car_open", undefined, "Open the car view")} href="../car/" testId="play-car" />
        <Row icon={<Users size={20} aria-hidden />} text={tr("ph_get_why", undefined, "Let friends join you, or play from anywhere")} action={tr("ph_get", undefined, "Get PS5Upload")} href={get} testId="play-get" />
      </div>
      <details className="group mt-4 rounded-2xl border border-white/10 bg-neutral-900 px-5" data-testid="play-how">
        <summary className={`flex min-h-[52px] cursor-pointer list-none items-center justify-between gap-3 rounded-lg text-[15px] font-medium [&::-webkit-details-marker]:hidden ${FOCUS}`}>
          {tr("ph_how", undefined, "How it works")}
          <ChevronDown size={18} aria-hidden className="shrink-0 text-white/60 transition-transform group-open:rotate-180 motion-reduce:transition-none" />
        </summary>
        <ol className="space-y-2 pb-5 text-[15px] leading-snug text-white/80">
          {steps.map((s, i) => (
            <li key={i} className="flex gap-3">
              <span className="w-4 shrink-0 text-end tabular-nums text-white/60">{i + 1}</span>
              <span className="min-w-0">{s}</span>
            </li>
          ))}
        </ol>
      </details>
      <footer className="mt-6 space-y-2 text-[13px] leading-snug text-white/60">
        <button type="button" className={`min-h-11 rounded-lg underline hover:text-white ${FOCUS}`} onClick={notice.show} data-testid="room-rules">
          {tr("room_notice_link", undefined, "Rules & responsibility")}
        </button>
        <p>
          {tr(
            "join_legal",
            undefined,
            "PS5Upload is free, unofficial and not affiliated with Sony. You're responsible for what you say and do while you play.",
          )}
        </p>
      </footer>
      {notice.sheet}
    </SitePageShell>
  );
}
