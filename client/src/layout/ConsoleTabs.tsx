import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import { ArrowLeft, ArrowRight, ChevronDown, Pencil, Plus, Trash2, X, Check } from "lucide-react";

import { useRosterStore, profileAccentForHost } from "../state/roster";
import { useHostRuntime } from "../state/connection";
import { useUploadQueueStore } from "../state/uploadQueue";
import { pkgLibraryStore } from "../state/pkgLibrary";
import { hostOf } from "../lib/addr";
import { useEdgeFade } from "../lib/edgeFade";
import { RTL_LANGS, useLangStore, useTr, type Translator } from "../state/lang";
import { consoleLight, consoleLightColor } from "../lib/consolePower";
import { consoleLightLabel } from "../lib/consoleLightLabel";
import { useRemoveConsole } from "../lib/useRemoveConsole";
import { MenuList, type MenuItem } from "../components/Menu";
import { ConsoleNameEditor } from "../components/ConsoleNameEditor";
import { dropTarget, isDrag, moveTarget } from "./consoleTabOrder";

/**
 * Console tab strip — one tab per PS5, always visible above the content.
 *
 * Each tab is effectively its own ps5upload "instance": switching tabs changes
 * which console you VIEW, but every console's operations (uploads + installs)
 * keep running in their own per-host background loops regardless of which tab
 * is active. Each tab shows a live status dot (from the fan-out poller's
 * per-host runtime) and an activity badge when that console is uploading or
 * installing — so you can run up to ~12 consoles at once and see them all.
 *
 * The tabs are put in order here (#1011): dragged with a mouse or pen, or moved from a tab's
 * menu (Move left / Move right), which is also where a console is renamed (#1061) or removed. The menu opens from
 * the small arrow on the tab of the console on show, and from a right-click (or a long press
 * where the system makes that a context menu) on any tab. The order is the roster's own, so the
 * sidebar picker follows it and it is kept across launches.
 */

function StatusDot({ host }: { host: string }) {
  const rt = useHostRuntime(host);
  const tr = useTr();
  // Rest mode is a calm accent with its own tooltip, not the red of a fault.
  const light = consoleLight(rt);
  const quiet = light === "rest" || light === "unreachable";
  // The dot is colour alone: the hidden text gives the tab its state for a screen reader.
  return (
    <>
      <span
        className="inline-block h-2 w-2 shrink-0 rounded-full"
        style={{ background: consoleLightColor(light) }}
        data-light={light}
        title={quiet ? consoleLightLabel(light, tr) : undefined}
        aria-hidden
      />
      <span className="sr-only">{consoleLightLabel(light, tr)}</span>
    </>
  );
}

/** True when this console has an upload or install running right now. */
function useConsoleBusy(host: string): boolean {
  const key = hostOf(host);
  const uploading = useUploadQueueStore((s) => !!s.runningHosts[key]);
  const installing = useStore(pkgLibraryStore(host), (s) => s.installing);
  return uploading || installing;
}

/** How many items wait in this console's queue (a number, so the tab only
 *  re-renders when the count changes, not on every progress tick). */
function useQueuedCount(host: string): number {
  const key = hostOf(host);
  return useUploadQueueStore(
    (s) =>
      s.items.filter((i) => i.status === "pending" && hostOf(i.addr) === key)
        .length,
  );
}

function ConsoleTab({
  id,
  name,
  host,
  accent,
  active,
  dragging,
  dropHere,
  menuOpen,
  onClick,
  onMenu,
}: {
  id: string;
  name: string;
  host: string;
  /** This console's identity color (roster-position palette). */
  accent: string | null;
  active: boolean;
  /** This tab is the one being dragged. */
  dragging: boolean;
  /** The dragged tab would be dropped on this tab's place. */
  dropHere: boolean;
  menuOpen: boolean;
  onClick: () => void;
  /** Open this tab's menu, hung from `anchor`; focus goes back to `returnTo` when it closes. */
  onMenu: (anchor: HTMLElement, returnTo: HTMLElement) => void;
}) {
  const busy = useConsoleBusy(host);
  const queued = useQueuedCount(host);
  const tr = useTr();
  const selectRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div
      data-console-tab={id}
      // A chip: the console on show is the filled white pill.
      className={`chip flex min-h-9 max-w-[14rem] shrink-0 items-stretch text-sm ${
        active ? "is-active" : ""
      } ${dragging ? "opacity-60" : ""} ${
        dropHere ? "outline outline-2 outline-offset-1 outline-[var(--color-accent)]" : ""
      }`}
      // Identity edge: each console keeps its own color on the pill's edge
      // (full strength when active, dimmed otherwise). Two same-model
      // consoles with similar default names stay tellable apart at a
      // glance, and the same color repeats on activity chips so rows match
      // tabs without reading names. Hex palette → append alpha for the dim.
      style={
        accent ? { borderColor: active ? accent : `${accent}66` } : undefined
      }
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.currentTarget, selectRef.current ?? e.currentTarget);
      }}
      // The whole pill switches, its rim too (a click there used to do nothing), except its menu
      // button. The button inside is for the keyboard: its click comes here.
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("[data-console-menu]")) return;
        onClick();
      }}
    >
      <button
        ref={selectRef}
        type="button"
        title={`${name} — ${host}`}
        aria-current={active ? "page" : undefined}
        data-console-id={id}
        className={`flex min-w-0 flex-1 items-center gap-2 rounded-full ps-3.5 ${active ? "pe-1" : "pe-3.5"}`}
      >
        <StatusDot host={host} />
        {/* Its own direction: in Arabic or Persian a Latin name was cut at its start. */}
        <span className="truncate" dir="auto">{name}</span>
        {busy && (
          <span
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"
            style={{ background: accent ?? "var(--color-accent)" }}
            aria-hidden
          />
        )}
        {queued > 0 && (
          <span
            className="shrink-0 rounded-full bg-[var(--color-surface-3)] px-1.5 text-xs tabular-nums text-[var(--color-muted)]"
            title={tr("console_tab_queue_count", { n: queued }, `${queued} in queue`)}
          >
            {queued}
          </span>
        )}
      </button>
      {/* On the console on show only: a second button on every tab made a long strip longer
          still. Every other tab has the same menu on a right-click. */}
      {active && (
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={tr("console_tab_menu", { name }, `Options for ${name}`)}
          title={tr("console_tab_menu", { name }, `Options for ${name}`)}
          data-console-menu={id}
          onClick={(e) => onMenu(e.currentTarget, e.currentTarget)}
          className="grid w-9 shrink-0 place-items-center self-stretch rounded-full text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
        >
          <ChevronDown size={14} aria-hidden />
        </button>
      )}
    </div>
  );
}

/** A tab's menu, on <body>: the strip scrolls sideways, which clips anything hung inside it,
 *  and the top bar's own layer is what `position: fixed` would measure from in there. */
function TabMenu({
  anchor,
  items,
  onClose,
}: {
  anchor: HTMLElement;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const openedAt = useRef(0);
  // Placed before paint: under the tab, slid back inside the window, above the tab when there
  // is no room below (a landscape phone).
  useLayoutEffect(() => {
    openedAt.current = performance.now();
    const el = ref.current;
    if (!el) return;
    const a = anchor.getBoundingClientRect();
    const m = el.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(a.left, window.innerWidth - m.width - margin));
    const below = a.bottom + 4;
    const top =
      below + m.height > window.innerHeight - margin && a.top - 4 - m.height >= margin
        ? a.top - 4 - m.height
        : below;
    setPos({ left, top });
  }, [anchor]);
  useEffect(() => {
    // A press anywhere else closes it. Not one on what it hangs from: that press toggles it.
    const outside = (e: Event) => {
      const t = e.target instanceof Node ? e.target : null;
      if (t && (ref.current?.contains(t) || anchor.contains(t))) return;
      onClose();
    };
    // The tab moves under a menu that stays put: close on anything that moves it. Scroll events
    // arrive a frame late: a strip still settling when the menu was asked for must not close it.
    const moved = (e: Event) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      if (e.type === "scroll" && performance.now() - openedAt.current < 250) return;
      onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", moved);
    window.addEventListener("scroll", moved, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", moved);
      window.removeEventListener("scroll", moved, true);
    };
  }, [anchor, onClose]);
  return createPortal(
    <div
      ref={ref}
      data-testid="console-tab-menu"
      className="glass-float elev-2 fixed z-50 max-h-[calc(100dvh-1rem)] w-max min-w-[11rem] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-[var(--radius-card)] p-1.5"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
    >
      <MenuList items={items} onClose={onClose} />
    </div>,
    document.body,
  );
}

/** A tab's menu: Rename (#1061), Move left / Move right when there is more than one console (an
 *  item at the edge is disabled), and Remove. Pure, so the menu is tested without a browser. */
export function consoleTabMenuItems({
  tr,
  index,
  count,
  rtl,
  onRename,
  onMove,
  onRemove,
}: {
  tr: Translator;
  /** The tab's place in the roster, and how many consoles there are. */
  index: number;
  count: number;
  rtl: boolean;
  onRename: () => void;
  /** Move the tab to this place. */
  onMove: (to: number) => void;
  onRemove: () => void;
}): MenuItem[] {
  return [
    {
      label: tr("cs_card_rename", undefined, "Rename"),
      icon: <Pencil size={12} />,
      onSelect: onRename,
      testId: "console-tab-rename",
    },
    ...(count > 1
      ? (["left", "right"] as const).map((side): MenuItem => {
          const to = moveTarget(index, count, side, rtl);
          return {
            label:
              side === "left"
                ? tr("console_tab_move_left", undefined, "Move left")
                : tr("console_tab_move_right", undefined, "Move right"),
            icon: side === "left" ? <ArrowLeft size={12} /> : <ArrowRight size={12} />,
            disabled: to === null,
            onSelect: () => {
              if (to !== null) onMove(to);
            },
            testId: `console-tab-move-${side}`,
          };
        })
      : []),
    {
      label: tr("remove", undefined, "Remove"),
      icon: <Trash2 size={12} />,
      destructive: true,
      separator: true,
      // Asked first, always (the same question as on the console's card).
      onSelect: onRemove,
      testId: "console-tab-remove",
    },
  ];
}

export default function ConsoleTabs() {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const activeId = useRosterStore((s) => s.active_id);
  const setActive = useRosterStore((s) => s.setActive);
  const add = useRosterStore((s) => s.add);
  const reorder = useRosterStore((s) => s.reorder);
  const rename = useRosterStore((s) => s.rename);
  const rtl = RTL_LANGS.has(useLangStore((s) => s.lang));
  const { askRemove, dialog: removeDialog } = useRemoveConsole();

  const [adding, setAdding] = useState(false);
  const [ip, setIp] = useState("");
  const [name, setName] = useState("");

  // The open tab menu: whose it is, what it hangs from, and where focus returns.
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement; returnTo: HTMLElement } | null>(null);
  const closeMenu = () => {
    setMenu((m) => {
      // Back to the tab, or the keyboard user starts again from the top of the page.
      if (m?.returnTo.isConnected) m.returnTo.focus();
      return null;
    });
  };

  // The console whose name is being edited in place of its tab (#1061).
  const [renaming, setRenaming] = useState<string | null>(null);
  // Focus goes back to the renamed tab once it is drawn again.
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (renaming || !refocus.current) return;
    const id = refocus.current;
    refocus.current = null;
    stripRef.current?.querySelector<HTMLElement>(`[data-console-id="${CSS.escape(id)}"]`)?.focus();
  }, [renaming]);
  const endRename = (id: string, name?: string) => {
    if (name !== undefined) rename(id, name);
    refocus.current = id;
    setRenaming(null);
  };

  // A tab being dragged with a mouse or pen, and the place it would be dropped at. A finger
  // scrolls the strip instead (the menu moves tabs on a phone).
  const press = useRef<{ id: string; x: number; pointer: number; dragging: boolean; to: number } | null>(null);
  const [drag, setDrag] = useState<{ id: string; to: number } | null>(null);
  // The click that ends a drag must not also switch console.
  const swallowClick = useRef(false);

  // The strip scrolls sideways when the tabs don't fit beside the top-bar
  // buttons. Fade the clipped edge so a half-cut pill reads as "more this
  // way", and keep the console on show in view (it could be scrolled out of
  // sight after a switch from the sidebar picker or the command palette).
  const stripRef = useRef<HTMLDivElement | null>(null);
  useEdgeFade(stripRef, `${profiles.length}:${adding}`);
  useEffect(() => {
    stripRef.current
      ?.querySelector<HTMLElement>('[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, profiles.length]);

  // Nothing to show before the first console is added (the first-run screens do that). With
  // one console the strip used to stay hidden as clutter, which also hid the "+": someone with
  // one PS5 had no "add a console" at the top of the window (#1011).
  // One console: no strip. It would sit in front of every single-console user to save one
  // click on something done once; a second console is added from the Consoles page.
  if (profiles.length < 2 && !adding) return null;

  const submitAdd = () => {
    const host = ip.trim();
    if (!host) {
      setAdding(false);
      return;
    }
    const idNew = add({ name: name.trim() || `PS5 (${host})`, host });
    setActive(idNew);
    setIp("");
    setName("");
    setAdding(false);
  };

  const tabEls = () =>
    Array.from(stripRef.current?.querySelectorAll<HTMLElement>("[data-console-tab]") ?? []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "touch" || e.button !== 0 || profiles.length < 2) return;
    const target = e.target as HTMLElement;
    const tab = target.closest<HTMLElement>("[data-console-tab]");
    if (!tab || target.closest("[data-console-menu]")) return;
    press.current = { id: tab.dataset.consoleTab ?? "", x: e.clientX, pointer: e.pointerId, dragging: false, to: -1 };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    if (!p.dragging) {
      if (!isDrag(p.x, e.clientX)) return;
      p.dragging = true;
      setMenu(null);
      // Moves keep coming when the pointer leaves the strip.
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // The pointer is already gone: the drag ends with the next event.
      }
    }
    const strip = e.currentTarget as HTMLElement;
    // Near an end of a strip that scrolls: bring the tabs past it into reach.
    const box = strip.getBoundingClientRect();
    if (e.clientX < box.left + 24) strip.scrollLeft -= 12;
    else if (e.clientX > box.right - 24) strip.scrollLeft += 12;
    const centers = tabEls().map((el) => {
      const r = el.getBoundingClientRect();
      return (r.left + r.right) / 2;
    });
    const to = dropTarget(centers, e.clientX);
    // Kept here too: a release right after the last move comes before the next render, and the
    // drop must go where the pointer was, not where the last drawn marker was.
    p.to = to;
    setDrag((d) => (d && d.id === p.id && d.to === to ? d : { id: p.id, to }));
  };
  const endPress = (e: React.PointerEvent, drop: boolean) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    press.current = null;
    if (!p.dragging) {
      // Let go just past the pill's rim (still under the drag distance): the browser makes no
      // click on the pill then, but it was one.
      const off = !(e.target as HTMLElement).closest?.(`[data-console-tab="${p.id}"]`);
      if (drop && off) {
        setMenu(null);
        setActive(p.id);
      }
      return;
    }
    swallowClick.current = true;
    // Cleared after the click this release makes (if it makes one).
    setTimeout(() => {
      swallowClick.current = false;
    }, 0);
    const from = profiles.findIndex((x) => x.id === p.id);
    if (drop && from >= 0 && p.to >= 0 && p.to !== from) reorder(from, p.to);
    // Moved a little and let go in its own place: a click that wobbled, so it switches (it was
    // swallowed as a drag, and took a few clicks).
    else if (drop && (p.to === from || p.to < 0)) {
      setMenu(null);
      setActive(p.id);
    }
    setDrag(null);
  };

  const menuProfile = menu ? profiles.find((p) => p.id === menu.id) : undefined;
  const menuIndex = menuProfile ? profiles.indexOf(menuProfile) : -1;
  const menuItems: MenuItem[] = menuProfile
    ? consoleTabMenuItems({
        tr,
        index: menuIndex,
        count: profiles.length,
        rtl,
        onRename: () => setRenaming(menuProfile.id),
        onMove: (to) => reorder(menuIndex, to),
        onRemove: () => void askRemove(menuProfile),
      })
    : [];

  return (
    <>
    <div
      ref={stripRef}
      // relative: each tab's screen-reader label is placed absolutely; held here it scrolls with
      // the strip and is cut off by it, rather than sitting past the screen's right edge (#856).
      // select-none: dragging a tab must not select the tabs' names.
      className="fade-x relative flex min-w-0 select-none items-center gap-2 overflow-x-auto px-1 py-1.5"
      data-console-strip=""
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endPress(e, true)}
      onPointerCancel={(e) => endPress(e, false)}
      onClickCapture={(e) => {
        if (!swallowClick.current) return;
        swallowClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {profiles.map((p, index) =>
        renaming === p.id ? (
          <ConsoleNameEditor
            key={p.id}
            name={p.name}
            host={p.host}
            onSave={(name) => endRename(p.id, name)}
            onCancel={() => endRename(p.id)}
            testId="console-tab-rename-editor"
          />
        ) : (
        <ConsoleTab
          key={p.id}
          id={p.id}
          name={p.name}
          host={p.host}
          accent={profileAccentForHost(p.host, profiles)}
          active={p.id === activeId}
          dragging={drag?.id === p.id}
          dropHere={!!drag && drag.id !== p.id && drag.to === index}
          menuOpen={menu?.id === p.id}
          onClick={() => {
            setMenu(null);
            setActive(p.id);
          }}
          onMenu={(anchor, returnTo) =>
            setMenu((m) => (m?.id === p.id ? null : { id: p.id, anchor, returnTo }))
          }
        />
        ),
      )}

      {adding ? (
        <div className="flex shrink-0 items-center gap-1 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-1.5 py-1">
          <input
            autoFocus
            value={ip}
            onChange={(e) => setIp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitAdd();
              if (e.key === "Escape") setAdding(false);
            }}
            placeholder={tr("console_tab_ip", "PS5 IP")}
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="w-28 rounded-full bg-[var(--color-surface)] px-3 py-1 text-sm outline-none"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitAdd();
              if (e.key === "Escape") setAdding(false);
            }}
            placeholder={tr("console_tab_name", "Name (optional)")}
            className="w-32 rounded-full bg-[var(--color-surface)] px-3 py-1 text-sm outline-none"
          />
          <button
            type="button"
            onClick={submitAdd}
            aria-label={tr("add", "Add")}
            className="rounded-full p-1 text-[var(--color-good)] hover:bg-[var(--color-surface-3)]"
          >
            <Check size={16} />
          </button>
          <button
            type="button"
            onClick={() => setAdding(false)}
            aria-label={tr("cancel", "Cancel")}
            className="rounded-full p-1 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)]"
          >
            <X size={16} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          aria-label={tr("console_tab_add", "Add a console")}
          title={tr("console_tab_add", "Add a console")}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-dashed border-[var(--color-border-strong)] text-[var(--color-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-text)]"
        >
          <Plus size={16} />
        </button>
      )}
    </div>
    {menu && menuProfile && <TabMenu anchor={menu.anchor} items={menuItems} onClose={closeMenu} />}
    {/* On <body> like the menu: a dialog drawn inside the top bar is measured from it. */}
    {removeDialog && typeof document !== "undefined" && createPortal(removeDialog, document.body)}
    </>
  );
}
