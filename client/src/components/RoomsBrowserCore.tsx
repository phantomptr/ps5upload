import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RefreshCw, Search, X } from "lucide-react";

import { fetchHubPreview, fetchRoomsWhy, type HubFailure, type HubMiss, type RoomsSource } from "../lib/room/hubRooms";
import { hubFailText, hubMissText } from "../lib/room/hubRoomsText";
import { HubStatusPillView, useHubStatus } from "./HubStatusPill";
import { LANGUAGE_LIST } from "../lib/languageNames";
import { playerNameProblem } from "../lib/room/names";
import { nameProblemText } from "../lib/room/nameText";
import { hiddenRooms, historyFor, hideRoom, playedHosts } from "../lib/room/played";
import type { Region } from "../lib/room/regions";
import {
  canWatchNow,
  cardAction,
  DEFAULT_QUERY,
  expectedFor,
  filterCount,
  hiddenBy,
  privateQueryString,
  privateSummary,
  keepUnchanged,
  olderVersion,
  refineOrder,
  ROOM_SORTS,
  watchAction,
  keepForConnection,
  visibleLocked,
  type CardAction,
  type Expected,
  type LockedRoom,
  type RoomCard,
  type RoomList,
  type RoomQuery,
  type RoomSort,
  type RoomsTabId,
} from "../lib/room/rooms";
import { saveRoomsTab, savedRoomsTab } from "../lib/room/roomsTab";
import type { NetTier } from "../lib/room/netWhy";
import { minutesSince, missRetryDelayMs, refreshDelayMs } from "../lib/room/refresh";
import { artImage, roomArt } from "../lib/room/roomArt";
import { useLockPageScroll } from "../lib/pageFill";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { useDocumentVisible } from "../lib/visibility";
import { useTr } from "../state/lang";
import { RoomCardView, cardActionText } from "./RoomCardView";
import { RoomDetails } from "./RoomDetails";
import { RoomsPrivate } from "./RoomsPrivate";

type Tr = ReturnType<typeof useTr>;

const SORT_KEY = "ps5upload.rooms.sort";

export function sortLabel(tr: Tr, s: RoomSort): string {
  switch (s) {
    case "best":
      return tr("rooms_sort_best", undefined, "Best for you");
    case "latency":
      return tr("rooms_sort_latency", undefined, "Lowest latency");
    case "game":
      return tr("rooms_sort_game", undefined, "Game");
    case "players":
      return tr("rooms_sort_players", undefined, "Most players");
    case "space":
      return tr("rooms_sort_space", undefined, "Has space");
    case "newest":
      return tr("rooms_sort_newest", undefined, "Newest");
  }
}

function savedSort(): RoomSort {
  const v = safeGetItem(SORT_KEY);
  return (ROOM_SORTS as readonly string[]).includes(v ?? "") ? (v as RoomSort) : "best";
}

/** What the knock form hands over: the name to show and, for a locked room, the password.
 *  `watch`: they ask to watch (no seat), not to play. */
export interface KnockInput {
  name: string;
  password: string | null;
  watch: boolean;
}

/**
 * The Rooms browser's public list (design 7.0), shared by the app (Play › Play Room › Rooms)
 * and the website's Rooms page: sort, filters, cards, Details, and the knock form (name, then the
 * password if any). Friends' rooms, Shared with you and Nearby come first from the caller
 * (`groups`), never paged away. Joining is the caller's (the same join flow as an invite).
 */
export function RoomsBrowserCore({
  source,
  me,
  version,
  groups,
  cover,
  dark = false,
  defaultName,
  onJoin,
  onCode,
  codeChip = true,
  emptyExtra,
  onCreate,
  ensureNotice,
  knockForm = true,
  myNet = "unknown",
  friendLids,
  testId = "rooms",
}: {
  source: RoomsSource | null;
  me: Region | null;
  /** This build's version ("A newer PS5Upload is available"). */
  version: string;
  groups?: ReactNode;
  /** This device's own sharp cover for a card's game, when it has one (the apps); otherwise the
   *  card shows the host's blurred cover, or a letter. */
  cover?: (c: RoomCard) => ReactNode;
  dark?: boolean;
  defaultName: string;
  onJoin: (card: RoomCard, k: KnockInput) => void;
  onCode?: () => void;
  /** The "Join with a code/link" chip beside Sort (the website). The apps have it as a Play tab already. */
  codeChip?: boolean;
  onCreate?: () => void;
  /** Something to do when the list is empty, beside Create and the invite (the website: get the app). */
  emptyExtra?: ReactNode;
  /** The responsibility notice before anything from Rooms on this device. */
  ensureNotice: () => Promise<boolean>;
  /** Ask for the name and password here (the apps); false: the caller does (the website hands
   *  over to its join page, which asks them as for an invite). */
  knockForm?: boolean;
  /** This device's own connection, as its engine's check found it (the apps; a browser page has
   *  no way to check, so the website leaves it out). Strict: the "Works with my connection" chip
   *  shows. */
  myNet?: NetTier;
  /** The listing ids of friends' rooms (their status lookup): those show in full in the
   *  caller's friends group, so their locked cards are left out here. */
  friendLids?: ReadonlySet<string>;
  testId?: string;
}) {
  const tr = useTr();
  // Public (the rooms one can ask to join) or Private (the private games running), remembered
  // on this device.
  const [tab, setTab] = useState<RoomsTabId>(savedRoomsTab);
  const [q, setQ] = useState<RoomQuery>(() => ({ ...DEFAULT_QUERY, sort: savedSort(), me }));
  const [list, setList] = useState<RoomList | HubMiss | null>(null);
  // What stood behind the last "unreachable" (shown under it, with a short code for a screenshot).
  const [fail, setFail] = useState<HubFailure | null>(null);
  const [pages, setPages] = useState<RoomCard[]>([]);
  const [lockedPages, setLockedPages] = useState<LockedRoom[]>([]);
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState<RoomCard | null>(null);
  const [knock, setKnock] = useState<{ card: RoomCard; watch: boolean } | null>(null);
  const [hidden, setHidden] = useState(() => hiddenRooms());
  const [focus, setFocus] = useState<string | null>(null);
  const seq = useRef(0);
  const played = useMemo(() => playedHosts(), []);
  // The covers' blur codes by art id: what this device keeps, then one ask per list for the rest.
  const [art, setArt] = useState<Record<string, string>>({});

  // Tries in a row that got no list, when the last try ended and when a list was last read: the
  // quiet refresh waits on the first two, "Updated … ago" counts from the third.
  const [fails, setFails] = useState(0);
  const [tried, setTried] = useState(0);
  const [readAt, setReadAt] = useState(0);
  const load = useCallback(
    async (query: RoomQuery, more: boolean, quiet = false) => {
      if (!source) return;
      const n = ++seq.current;
      setBusy(true);
      // The Private tab asks for the locked summaries alone (its own query, no filters).
      const { list: r, fail: why } = await fetchRoomsWhy(source, tab === "private" ? privateQueryString(query.page) : query);
      if (n !== seq.current) return;
      setFail(why);
      setBusy(false);
      setTried(Date.now());
      setFails((f) => (typeof r === "object" ? 0 : f + 1));
      // A quiet refresh that couldn't reach the hub keeps the list on show: "Updated … ago" says
      // how old it is, and the next try comes later.
      setList((old) => (quiet && r === "unreachable" && old && typeof old === "object" ? old : r));
      if (typeof r === "object") {
        setReadAt(Date.now());
        // A refresh keeps the cards that did not change as they were: only the others draw again.
        setPages((old) => (more ? [...old, ...r.rooms.filter((c) => !old.some((o) => o.room === c.room))] : keepUnchanged(old, r.rooms)));
        setLockedPages((old) => (more ? [...old, ...r.locked.filter((l) => !old.some((o) => o.lid === l.lid))] : r.locked));
        const ids = tab === "private" ? [] : r.rooms.map((c) => c.art).filter(Boolean);
        if (ids.length) {
          void roomArt.load(source, ids).then((found) => {
            setArt((old) => (Object.keys(found).every((id) => old[id] === found[id]) ? old : { ...old, ...found }));
          });
        }
      }
    },
    [source, tab],
  );
  useEffect(() => {
    void load(q, q.page > 0);
  }, [q, load]);
  const set = (p: Partial<RoomQuery>) => setQ((old) => ({ ...old, ...p, page: 0 }));
  const pickTab = (t: RoomsTabId) => {
    if (t === tab) return;
    saveRoomsTab(t);
    // The other tab's list from its first page: nothing of this one's stays on show, and an
    // answer still on its way for this one is dropped.
    seq.current++;
    setBusy(false);
    setList(null);
    setFail(null);
    setPages([]);
    setLockedPages([]);
    setReadAt(0);
    setFails(0);
    setQ((old) => ({ ...old, page: 0 }));
    setTab(t);
  };

  // Refresh by hand: the icon turns long enough to be seen even when the answer is instant.
  const [spin, setSpin] = useState(false);
  const refresh = () => {
    setSpin(true);
    setTimeout(() => setSpin(false), 700);
    set({});
  };
  // …and on its own while the list is on show (lib/room/refresh.ts): never while the page is
  // hidden, sooner when it is looked at again, later after a try that failed. Not past the first
  // page: a refresh would take the rooms a person paged to from under them.
  const visible = useDocumentVisible();
  // The rooms server's own status, beside the list's heading (on both tabs).
  const hubStatus = useHubStatus(source);
  const back = useRef(false);
  // The browser says the device is online again: as coming back to the page, a reason to ask now.
  const [online, setOnline] = useState(0);
  useEffect(() => {
    const on = () => {
      back.current = true;
      setOnline((n) => n + 1);
    };
    window.addEventListener("online", on);
    return () => window.removeEventListener("online", on);
  }, []);
  // No list on show, only "can't reach": the next try comes soon, and at once when the page is
  // looked at again or the device is back online (a phone put away mid-ask fails that ask).
  const missing = list === "unreachable";
  const retryMs = fail?.retryMs ?? 0;
  useEffect(() => {
    if (!visible) {
      back.current = true;
      return;
    }
    if (!source || busy || !tried || q.page > 0) return;
    const delay = missing ? missRetryDelayMs(fails, back.current, retryMs) : refreshDelayMs(fails, back.current);
    const wait = Math.max(0, tried + delay - Date.now());
    const t = setTimeout(() => {
      back.current = false;
      void load(q, false, true);
    }, wait);
    return () => clearTimeout(t);
  }, [visible, online, source, busy, tried, fails, missing, retryMs, q, load]);
  // "Updated 2 min ago": the clock it is read against moves while the page is on show.
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (!visible) return;
    setClock(Date.now());
    const t = setInterval(() => setClock(Date.now()), 20_000);
    return () => clearInterval(t);
  }, [visible, readAt]);
  const ago = readAt && clock ? minutesSince(readAt, clock) : null;

  // The time measurements are judged against: when this list was read.
  const [now, setNow] = useState(0);
  useEffect(() => setNow(Date.now()), [pages]);
  const exp = useCallback((c: RoomCard) => expectedFor(c, me, historyFor(c.tag, played), now), [me, played, now]);
  const cards = refineOrder(
    // "Can watch" works on the rooms the list has: those with a viewer's place free.
    keepForConnection(
      pages.filter((c) => !hiddenBy(c, hidden) && (!q.watch || canWatchNow(c))),
      q,
    ),
    q.sort,
    exp,
    focus != null,
  );
  const locked = useMemo(() => (tab === "private" ? visibleLocked(lockedPages, friendLids) : []), [tab, lockedPages, friendLids]);
  const nFilters = filterCount(q);
  const meta = typeof list === "object" && list ? list : null;
  const minProto = meta?.proto.min;
  const newer = meta?.appLatest && olderVersion(version, meta.appLatest) ? meta.appLatest : null;

  const ask = async (c: RoomCard, watch = false) => {
    if (!(await ensureNotice())) return;
    setDetails(null);
    if (knockForm) setKnock({ card: c, watch });
    else onJoin(c, { name: "", password: null, watch });
  };

  // What a card's buttons do, the same functions from one draw to the next (RoomRow is memoised).
  const askRef = useRef(ask);
  useEffect(() => {
    askRef.current = ask;
  });
  const rowActions = useMemo<RowActions>(
    () => ({
      ask: (c, watch) => void askRef.current(c, watch),
      details: setDetails,
      focus: setFocus,
      hide: (c) => {
        hideRoom(`tag:${c.tag}`);
        setHidden(hiddenRooms());
      },
    }),
    [],
  );

  const muted = dark ? "text-white/60" : "text-[var(--color-muted)]";
  const field = dark
    ? "rounded-lg border border-white/15 bg-black px-3 py-1.5 text-sm text-white outline-none focus:border-white/50"
    : "rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-sm";
  const chip = (on: boolean) =>
    `rounded-full px-2.5 py-1 text-xs ${
      on
        ? dark
          ? "bg-white text-black"
          : "bg-[var(--color-accent-solid)] text-[var(--color-on-accent,#fff)]"
        : dark
          ? "bg-white/10"
          : "border border-[var(--color-border)]"
    }`;

  const tabButton = (t: RoomsTabId, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === t}
      className={`min-h-11 flex-1 rounded-full px-4 text-sm font-medium sm:flex-none ${
        tab === t ? (dark ? "bg-white text-black" : "bg-[var(--color-accent-solid)] text-[var(--color-on-accent,#fff)]") : dark ? "bg-white/10" : "border border-[var(--color-border)]"
      }`}
      onClick={() => pickTab(t)}
      data-testid={`${testId}-tab-${t}`}
    >
      {label}
    </button>
  );
  const clear = () => setQ({ ...DEFAULT_QUERY, sort: q.sort, me });

  // Refresh where the list is: a button with its name, big enough for a thumb, and how old the
  // list is (a page saved to a phone's Home Screen has no browser reload); then loading and
  // "can't reach". The same row on both tabs.
  const status = (
    <>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold" data-testid={`${testId}-heading`}>
            {tab === "private" ? tr("rooms_private_heading", undefined, "Private rooms") : tr("rooms_public", undefined, "Public rooms")}
          </h3>
          {ago != null && (
            <p className={`text-xs ${muted}`} data-testid={`${testId}-updated`}>
              {ago === 0 ? tr("rooms_updated_now", undefined, "Updated just now") : tr("rooms_updated_min", { n: ago }, `Updated ${ago} min ago`)}
            </p>
          )}
          <HubStatusPillView view={hubStatus.view} busy={hubStatus.busy} onRetry={hubStatus.refresh} dark={dark} testId={`${testId}-hub`} />
        </div>
        <button
          type="button"
          className={`inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full px-4 text-sm font-medium ${
            dark ? "bg-white/10 active:bg-white/20" : "border border-[var(--color-border)] hover:bg-[var(--color-surface)]"
          }`}
          onClick={refresh}
          aria-busy={busy}
          data-testid={`${testId}-refresh`}
        >
          <RefreshCw size={16} className={busy || spin ? "animate-spin" : ""} aria-hidden />
          {tr("rooms_refresh", undefined, "Refresh")}
        </button>
      </div>
      {list === null && <p className={`text-sm ${muted}`}>{tr("rooms_loading", undefined, "Looking for rooms…")}</p>}
      {typeof list === "string" && (
        <div className="space-y-2" data-testid={`${testId}-miss`} data-why={list} data-fail={list === "unreachable" ? fail?.why : undefined}>
          <p className={`text-sm ${muted}`}>{list === "unreachable" ? hubFailText(tr, fail?.why) : hubMissText(tr, list)}</p>
          {/* What happened, short and selectable: a screenshot or a copy tells us. Not words: the
              same in every language, left to right. */}
          {list === "unreachable" && fail && (
            <p className={`text-[11px] ${muted}`}>
              <bdi dir="ltr" className="select-text font-mono" data-testid={`${testId}-miss-code`}>
                {fail.code}
              </bdi>
            </p>
          )}
          {list === "unreachable" && (
            <button type="button" className={chip(false)} onClick={refresh}>
              {tr("join_retry", undefined, "Try again")}
            </button>
          )}
        </div>
      )}
    </>
  );
  const more =
    meta?.next != null ? (
      <button type="button" className={chip(false)} onClick={() => setQ((o) => ({ ...o, page: meta.next ?? 0 }))} data-testid={`${testId}-more`}>
        {tr("rooms_more", undefined, "More rooms")}
      </button>
    ) : null;

  return (
    <section className="space-y-3" data-testid={testId}>
      <div className="flex gap-2" role="tablist" data-testid={`${testId}-tabs`}>
        {tabButton("public", tr("rooms_tab_public", undefined, "Public"))}
        {tabButton("private", tr("rooms_tab_private", undefined, "Private"))}
      </div>
      {tab === "private" ? (
        <RoomsPrivate
          summary={privateSummary(meta, locked)}
          locked={locked}
          loaded={!!meta}
          dark={dark}
          onCode={onCode}
          status={status}
          more={more}
          testId={testId}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-[10rem] flex-1">
              <Search size={14} className={`absolute start-2.5 top-1/2 -translate-y-1/2 ${muted}`} aria-hidden />
              <input
                value={q.game}
                onChange={(e) => set({ game: e.target.value })}
                placeholder={tr("rooms_search_game", undefined, "Search a game…")}
                aria-label={tr("rooms_search_game", undefined, "Search a game…")}
                className={`${field} w-full ps-8`}
                data-testid={`${testId}-search`}
              />
            </label>
            <select
              value={q.sort}
              onChange={(e) => {
                safeSetItem(SORT_KEY, e.target.value);
                set({ sort: e.target.value as RoomSort });
              }}
              aria-label={tr("rooms_sort", undefined, "Sort")}
              className={field}
              data-testid={`${testId}-sort`}
            >
              {ROOM_SORTS.map((s) => (
                <option key={s} value={s}>
                  {sortLabel(tr, s)}
                </option>
              ))}
            </select>
            {onCode && codeChip && (
              <button type="button" className={chip(false)} onClick={onCode} data-testid={`${testId}-code`}>
                {tr("rooms_code_link", undefined, "Join with a code/link")}
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5" data-testid={`${testId}-filters`}>
            <button type="button" className={chip(q.free)} aria-pressed={q.free} onClick={() => set({ free: !q.free })}>
              {tr("rooms_sort_space", undefined, "Has space")}
            </button>
            <button type="button" className={chip(q.nopw)} aria-pressed={q.nopw} onClick={() => set({ nopw: !q.nopw })}>
              {tr("rooms_no_password", undefined, "No password")}
            </button>
            <button type="button" className={chip(q.compatible)} aria-pressed={q.compatible} onClick={() => set({ compatible: !q.compatible })}>
              {tr("rooms_compatible", undefined, "Works with my version")}
            </button>
            {(myNet === "strict" || q.open) && (
              <button
                type="button"
                className={chip(q.open)}
                aria-pressed={q.open}
                title={tr("rooms_my_connection_hint", undefined, "Your router is strict. This shows only hosts with an open port, which you can connect to.")}
                onClick={() => set({ open: !q.open })}
                data-testid={`${testId}-my-connection`}
              >
                {tr("rooms_my_connection", undefined, "Works with my connection")}
              </button>
            )}
            <button
              type="button"
              className={chip(q.near)}
              aria-pressed={q.near}
              disabled={!me}
              title={tr("rooms_close_to_you_hint", undefined, "Estimated from your region, not measured.")}
              onClick={() => set({ near: !q.near })}
              data-testid={`${testId}-close`}
            >
              {tr("rooms_close_to_you", undefined, "Close to you (about 70 ms or less)")}
            </button>
            <button type="button" className={chip(q.watch)} aria-pressed={q.watch} onClick={() => set({ watch: !q.watch })} data-testid={`${testId}-can-watch`}>
              {tr("rooms_can_watch", undefined, "Can watch")}
            </button>
            <select
              value={q.lang ?? ""}
              onChange={(e) => set({ lang: e.target.value || null })}
              aria-label={tr("room_language", undefined, "Language")}
              className={`${field} py-1 text-xs`}
              data-testid={`${testId}-lang`}
            >
              <option value="">{tr("rooms_any_language", undefined, "Any language")}</option>
              {LANGUAGE_LIST.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
            {nFilters > 0 && (
              <span className={`text-xs ${muted}`} data-testid={`${testId}-filters-on`}>
                {tr("rooms_filters_on", { n: nFilters }, `Filters on (${nFilters})`)}{" "}
                <button type="button" className="underline" onClick={clear} data-testid={`${testId}-clear`}>
                  {tr("rooms_clear_filters", undefined, "Clear filters")}
                </button>
              </span>
            )}
          </div>
          {/* The closeness filter is a guess from the regions: said where it is on (a phone has no
              pointer to show the button's title). */}
          {q.near && (
            <p className={`text-xs ${muted}`} data-testid={`${testId}-close-hint`}>
              {tr("rooms_close_to_you_hint", undefined, "Estimated from your region, not measured.")}
            </p>
          )}
          {newer && (
            <p className={`text-xs ${muted}`} data-testid={`${testId}-newer`}>
              {tr("rooms_newer_app", undefined, "A newer PS5Upload is available")} ({newer})
            </p>
          )}

          {groups}

          {status}
          {meta && cards.length === 0 && (
            <div className="space-y-2" data-testid={`${testId}-empty`}>
              {nFilters > 0 ? (
                <p className={`text-sm ${muted}`}>
                  {tr("rooms_none_match_filters", undefined, "No rooms match your filters.")}{" "}
                  <button type="button" className="underline" onClick={clear}>
                    {tr("rooms_clear_filters", undefined, "Clear filters")}
                  </button>
                </p>
              ) : (
                <>
                  <p className={`text-sm ${muted}`}>
                    {tr("rooms_none", undefined, "No public rooms right now.")} {tr("rooms_none_explain", undefined, "Private rooms need the host's room code. This list updates by itself.")}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {onCreate && (
                      <button type="button" className={chip(true)} onClick={onCreate}>
                        {tr("room_create", undefined, "Create a Play Room")}
                      </button>
                    )}
                    {onCode && (
                      <button type="button" className={chip(false)} onClick={onCode}>
                        {tr("rooms_got_invite", undefined, "Got an invite? Join with a code/link")}
                      </button>
                    )}
                    {emptyExtra}
                  </div>
                </>
              )}
            </div>
          )}
          {cards.length > 0 && (
            <ul className="space-y-2" data-testid={`${testId}-list`}>
              {cards.map((c) => (
                <RoomRow
                  key={c.room}
                  card={c}
                  expected={exp(c)}
                  action={cardAction(c, { minProto })}
                  dark={dark}
                  cover={cover}
                  art={c.art ? artImage(art[c.art] ?? roomArt.code(c.art)) : null}
                  on={rowActions}
                />
              ))}
            </ul>
          )}
          {more}
        </>
      )}
      {details && source && (
        <Sheet dark={dark} onClose={() => setDetails(null)}>
          <RoomDetails
            card={details}
            myNet={myNet}
            expected={exp(details)}
            dark={dark}
            load={() => fetchHubPreview(source, details.room)}
            onAsk={() => void ask(details)}
            askLabel={cardActionText(tr, cardAction(details, { minProto }), details.proto)}
            askDisabled={!["ask", "join"].includes(cardAction(details, { minProto }))}
            watch={watchAction(details, cardAction(details, { minProto }))}
            onWatch={() => void ask(details, true)}
          />
        </Sheet>
      )}
      {knock && (
        <Sheet dark={dark} onClose={() => setKnock(null)}>
          <KnockForm
            card={knock.card}
            watch={knock.watch}
            dark={dark}
            defaultName={defaultName}
            onGo={(k) => {
              setKnock(null);
              onJoin(knock.card, k);
            }}
          />
        </Sheet>
      )}
    </section>
  );
}

/** A sheet over the page (bottom on a phone, centred on a computer). */
export function Sheet({ children, onClose, dark }: { children: ReactNode; onClose: () => void; dark: boolean }) {
  const tr = useTr();
  useLockPageScroll();
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center" onClick={onClose} role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        className={`relative max-h-[90dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-2xl p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:rounded-2xl ${
          dark ? "bg-neutral-900 text-white" : "bg-[var(--color-surface-raised)]"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <button type="button" onClick={onClose} aria-label={tr("rp_phone_close", undefined, "Close")} className="absolute end-3 top-3 rounded p-1 opacity-70 hover:opacity-100">
          <X size={16} />
        </button>
        {children}
      </div>
    </div>
  );
}

/** What a card's buttons do: one set for the whole list, the same from draw to draw. */
interface RowActions {
  ask: (c: RoomCard, watch?: boolean) => void;
  details: (c: RoomCard) => void;
  focus: (room: string | null) => void;
  hide: (c: RoomCard) => void;
}

interface RowProps {
  card: RoomCard;
  expected: Expected | null;
  action: CardAction;
  dark: boolean;
  cover?: (c: RoomCard) => ReactNode;
  art: string | null;
  on: RowActions;
}

/** A row draws again only when what it shows changed: a refresh that changed two rooms of 120
 *  draws two cards (the list keeps unchanged cards as they were, lib/room/rooms.ts keepUnchanged),
 *  and pointing at a card draws none. The expected ping is a new object each draw: by value. */
export function sameRow(a: RowProps, b: RowProps): boolean {
  return (
    a.card === b.card &&
    a.action === b.action &&
    a.dark === b.dark &&
    a.cover === b.cover &&
    a.art === b.art &&
    a.on === b.on &&
    a.expected?.ms === b.expected?.ms &&
    a.expected?.kind === b.expected?.kind &&
    a.expected?.tier === b.expected?.tier
  );
}

const RoomRow = memo(function RoomRow({ card: c, expected, action, dark, cover, art, on }: RowProps) {
  const tr = useTr();
  const muted = dark ? "text-white/60" : "text-[var(--color-muted)]";
  return (
    <div onMouseEnter={() => on.focus(c.room)} onMouseLeave={() => on.focus(null)} onFocus={() => on.focus(c.room)} onBlur={() => on.focus(null)}>
      <RoomCardView
        card={c}
        expected={expected}
        action={action}
        dark={dark}
        cover={cover?.(c)}
        art={art}
        onAction={() => on.ask(c)}
        watch={watchAction(c, action)}
        onWatch={() => on.ask(c, true)}
        onDetails={() => on.details(c)}
        extra={
          <button type="button" className={`text-[11px] underline ${muted}`} onClick={() => on.hide(c)} data-testid="room-card-hide">
            {tr("rooms_hide_host", undefined, "Hide this host")}
          </button>
        }
      />
    </div>
  );
}, sameRow);

/** "Ask to join <room>": your name, the password if the room has one (design 7.1). */
export function KnockForm({
  card,
  watch = false,
  dark,
  defaultName,
  onGo,
}: {
  card: Pick<RoomCard, "name" | "pw">;
  /** They ask to watch (no seat), not to play. */
  watch?: boolean;
  dark: boolean;
  defaultName: string;
  onGo: (k: KnockInput) => void;
}) {
  const tr = useTr();
  const [name, setName] = useState(defaultName);
  const [pw, setPw] = useState("");
  const problem = playerNameProblem(name);
  const ok = !problem && (!card.pw || pw.length >= 4);
  const field = dark
    ? "block w-full rounded-lg border border-white/15 bg-black px-3 py-2 text-base text-white outline-none focus:border-white/50"
    : "block w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm";
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onGo({ name: name.trim(), password: card.pw ? pw : null, watch });
      }}
      data-testid="room-knock"
    >
      <h2 className="text-base font-semibold" data-testid="room-knock-title">
        {watch ? tr("rooms_watch_title", { room: card.name }, `Ask to watch ${card.name}`) : tr("rooms_ask_title", { room: card.name }, `Ask to join ${card.name}`)}
      </h2>
      <label className="block space-y-1">
        <span className="text-sm font-medium">{tr("join_name_label", undefined, "Your name")}</span>
        <input value={name} maxLength={24} onChange={(e) => setName(e.target.value)} autoComplete="nickname" className={field} data-testid="room-knock-name" />
        {name.trim() && problem && <span className="block text-xs text-amber-500">{nameProblemText(tr, problem, false)}</span>}
      </label>
      {card.pw && (
        <label className="block space-y-1">
          <span className="text-sm font-medium">{tr("room_password", undefined, "Password")}</span>
          <input type="password" value={pw} maxLength={64} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" className={field} data-testid="room-knock-password" />
        </label>
      )}
      <button
        type="submit"
        disabled={!ok}
        className={
          dark
            ? "w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black disabled:opacity-40"
            : "w-full rounded-full bg-[var(--color-accent-solid)] py-2 text-sm font-semibold text-[var(--color-on-accent,#fff)] disabled:opacity-40"
        }
        data-testid="room-knock-go"
      >
        {tr("rooms_ask_go", undefined, "Ask")}
      </button>
    </form>
  );
}
