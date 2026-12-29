import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { ArrowDown, ArrowUp, Check, ChevronDown, ListOrdered, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";

import { ConsoleNameEditor } from "../components/ConsoleNameEditor";
import { MenuList, type MenuItem } from "../components/Menu";
import { Modal } from "../components/Modal";
import { hostOf } from "../lib/addr";
import { typingIn } from "../lib/room/voiceControls";
import { isTauriEnv } from "../lib/tauriEnv";
import { useRemoveConsole } from "../lib/useRemoveConsole";
import { useTr, type Translator } from "../state/lang";
import { useActiveProfile, useRosterStore, type PS5Profile } from "../state/roster";
import { ConsoleAvatar, useConsoleNow } from "./ConsoleAvatar";
import { ManageConsolesModal } from "./ManageConsolesModal";
import { dropTarget, isDrag, moveTarget } from "./consoleTabOrder";

/**
 * The one place that shows which PS5 the app works with, and switches to another (14.0.0).
 *
 * On a computer it is the list at the top of the sidebar: every console with its badge, its name
 * and what it is doing, and one click switches. The folded sidebar shows the badges. On a phone the
 * console on show takes the app's name's place in the top bar, with the others' badges beside it,
 * one tap each; tapping its name opens the whole list. Before, the same console stood in a tab, a
 * sidebar menu and the status bar, each of its own kind.
 *
 * Every console's uploads and installs go on whichever one is on show. A row's menu (its dots, or a
 * right-click) renames (#1061), moves (#1011) and removes a console; with a mouse a row can also be
 * dragged to its place. The order is the roster's own and is kept.
 */

/** A console's menu, on <body>: the list scrolls, which clips anything hung inside it. */
function RowMenu({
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
  // Placed before paint: under the row, slid back inside the window, above the row when there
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
    // The row moves under a menu that stays put: close on anything that moves it. Scroll events
    // arrive a frame late: a list still settling when the menu was asked for must not close it.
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
      data-testid="console-menu"
      className="glass-float elev-2 fixed z-50 max-h-[calc(100dvh-1rem)] w-max min-w-[11rem] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-[var(--radius-card)] p-1.5"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
    >
      <MenuList items={items} onClose={onClose} />
    </div>,
    document.body,
  );
}


/** A console's menu. Pure, so it is tested without a browser. A move at the edge is disabled. */
export function consoleMenuItems({
  tr,
  index,
  count,
  onRename,
  onMove,
  onAdd,
  onRemove,
}: {
  tr: Translator;
  /** The console's place in the roster, and how many there are. */
  index: number;
  count: number;
  onRename: () => void;
  onMove: (to: number) => void;
  onAdd: () => void;
  onRemove: () => void;
}): MenuItem[] {
  const move = (side: "up" | "down"): MenuItem => {
    const to = moveTarget(index, count, side === "up" ? "left" : "right", false);
    return {
      label: side === "up" ? tr("roster_move_up", undefined, "Move up") : tr("roster_move_down", undefined, "Move down"),
      icon: side === "up" ? <ArrowUp size={12} /> : <ArrowDown size={12} />,
      disabled: to === null,
      onSelect: () => {
        if (to !== null) onMove(to);
      },
      testId: `console-move-${side}`,
    };
  };
  return [
    {
      label: tr("cs_card_rename", undefined, "Rename"),
      icon: <Pencil size={12} />,
      onSelect: onRename,
      testId: "console-rename",
    },
    ...(count > 1 ? [move("up"), move("down")] : []),
    { label: tr("cs_add_title", undefined, "Add a PS5"), icon: <Plus size={12} />, onSelect: onAdd, testId: "roster-add" },
    {
      label: tr("remove", undefined, "Remove"),
      icon: <Trash2 size={12} />,
      destructive: true,
      separator: true,
      // Asked first, always (the same question as on the console's card).
      onSelect: onRemove,
      testId: "console-remove",
    },
  ];
}

/** Alt and a number picks that console, on any screen. Not while typing (Alt makes characters on a
 *  Mac), and not while a stream holds the keyboard. */
export function consoleShortcut(e: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "code">): number | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  const m = /^Digit([1-9])$/.exec(e.code);
  return m ? Number(m[1]) - 1 : null;
}

function useConsoleShortcuts(profiles: PS5Profile[], pick: (id: string) => void) {
  const latest = useRef({ profiles, pick });
  useEffect(() => {
    latest.current = { profiles, pick };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const at = consoleShortcut(e);
      if (at === null || e.defaultPrevented || e.repeat || typingIn(e.target) || document.pointerLockElement) return;
      const { profiles: list, pick: go } = latest.current;
      if (list.length < 2 || !list[at]) return;
      e.preventDefault();
      go(list[at].id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** How long a finger rests on a row before its menu opens. */
const HOLD_MS = 500;

/** A long press on a touch screen, by our own clock: an iPad's browser sends no `contextmenu`, and
 *  where one comes too the menu must not open twice. The click a held finger may end with is not a
 *  pick: ask `ended` first. */
function useHold(open: () => void) {
  const held = useRef<{ x: number; y: number; timer: number; done: boolean } | null>(null);
  const stop = () => window.clearTimeout(held.current?.timer);
  useEffect(() => stop, []);
  return {
    /** The browser's own long press or right-click. False: the menu is open already. */
    native: () => {
      stop();
      if (held.current?.done) return false;
      if (held.current) held.current.done = true;
      return true;
    },
    /** Whether this click only ends a hold (a keyboard's click never does). */
    ended: (e: React.MouseEvent) => e.detail > 0 && !!held.current?.done,
    on: {
      onPointerDown: (e: React.PointerEvent) => {
        stop();
        held.current = null;
        if (e.pointerType !== "touch") return;
        const at = {
          x: e.clientX,
          y: e.clientY,
          done: false,
          timer: window.setTimeout(() => {
            at.done = true;
            open();
          }, HOLD_MS),
        };
        held.current = at;
      },
      onPointerMove: (e: React.PointerEvent) => {
        const h = held.current;
        if (h && Math.hypot(e.clientX - h.x, e.clientY - h.y) > 10) stop();
      },
      onPointerUp: stop,
      onPointerCancel: stop,
    },
  };
}

function ConsoleRow({
  p,
  active,
  dragging,
  dropHere,
  menuOpen,
  shortcut,
  onPick,
  onMenu,
}: {
  p: PS5Profile;
  active: boolean;
  dragging: boolean;
  dropHere: boolean;
  menuOpen: boolean;
  /** Its number for Alt + number, 0 for none. */
  shortcut: number;
  onPick: () => void;
  onMenu: (anchor: HTMLElement, returnTo: HTMLElement) => void;
}) {
  const tr = useTr();
  const now = useConsoleNow(p.host);
  const ref = useRef<HTMLButtonElement | null>(null);
  const label = active ? p.name : tr("console_switch_to", { name: p.name }, "Switch to {name}");
  const row = useRef<HTMLLIElement | null>(null);
  const openMenu = () => {
    if (row.current) onMenu(row.current, ref.current ?? row.current);
  };
  const hold = useHold(openMenu);
  return (
    <li
      ref={row}
      {...hold.on}
      data-console-tab={p.id}
      className={`console-row ${active ? "is-active" : ""} ${dragging ? "opacity-60" : ""} ${dropHere ? "is-drop" : ""}`}
      onContextMenu={(e) => {
        e.preventDefault();
        if (hold.native()) openMenu();
      }}
      // The whole row picks, except its menu button. The button inside is for the keyboard: its
      // click comes here.
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest("[data-console-menu]") && !hold.ended(e)) onPick();
      }}
    >
      <button
        ref={ref}
        type="button"
        title={`${label}\n${hostOf(p.host)}${shortcut && !active ? ` · Alt+${shortcut}` : ""}`}
        aria-current={active ? "true" : undefined}
        data-console-id={p.id}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[inherit] text-start"
      >
        <ConsoleAvatar host={p.host} name={p.name} size={active ? 38 : 30} />
        <span className="min-w-0 flex-1">
          {/* Its own direction: in Arabic or Persian a Latin name was cut at its start. */}
          <span
            dir="auto"
            className={`block truncate rtl:[text-align:right] ${active ? "text-[0.875rem] font-semibold" : "text-[0.8125rem] font-medium"}`}
          >
            {p.name}
          </span>
          <span className="block truncate text-xs tabular-nums text-[var(--color-muted)]" data-testid="console-now">
            {now.text}
          </span>
        </span>
      </button>
      {/* On the console on show only: on the others a click at that end is meant to switch. Their
          menu is on a right-click (a long press on a touch screen). */}
      {active && (
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={tr("console_tab_menu", { name: p.name }, `Options for ${p.name}`)}
          title={tr("console_tab_menu", { name: p.name }, `Options for ${p.name}`)}
          data-console-menu={p.id}
          onClick={(e) => onMenu(e.currentTarget, e.currentTarget)}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
        >
          <MoreHorizontal size={16} aria-hidden />
        </button>
      )}
    </li>
  );
}

/** The sidebar's list, or its badges when the sidebar is folded. */
export function ConsoleSwitcher({ collapsed = false }: { collapsed?: boolean }) {
  const tr = useTr();
  const navigate = useNavigate();
  const profiles = useRosterStore((s) => s.profiles);
  const activeId = useRosterStore((s) => s.active_id);
  const setActive = useRosterStore((s) => s.setActive);
  const reorder = useRosterStore((s) => s.reorder);
  const rename = useRosterStore((s) => s.rename);
  const { askRemove, dialog: removeDialog } = useRemoveConsole();
  const listRef = useRef<HTMLUListElement | null>(null);

  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement; returnTo: HTMLElement } | null>(null);
  const closeMenu = () => {
    setMenu((m) => {
      // Back to the row, or a keyboard user starts again from the top of the page.
      if (m?.returnTo.isConnected) m.returnTo.focus();
      return null;
    });
  };

  // The console whose name is being edited in place of its row; focus returns to it afterwards.
  const [renaming, setRenaming] = useState<string | null>(null);
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (renaming || !refocus.current) return;
    const id = refocus.current;
    refocus.current = null;
    listRef.current?.querySelector<HTMLElement>(`[data-console-id="${CSS.escape(id)}"]`)?.focus();
  }, [renaming]);
  const endRename = (id: string, name?: string) => {
    if (name !== undefined) rename(id, name);
    refocus.current = id;
    setRenaming(null);
  };

  // A list too long for its place: the console on show stays in view.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeId, profiles.length]);

  // The console on show opens its own page; any other one is switched to.
  const pick = (id: string) => {
    setMenu(null);
    if (id === activeId) navigate(`/connection?console=${encodeURIComponent(id)}`);
    else setActive(id);
  };
  useConsoleShortcuts(profiles, (id) => {
    if (id !== activeId) setActive(id);
  });

  const press = useRef<{ id: string; y: number; pointer: number; dragging: boolean; to: number } | null>(null);
  const [drag, setDrag] = useState<{ id: string; to: number } | null>(null);
  // The click that ends a drag must not also switch console.
  const swallowClick = useRef(false);
  const onPointerDown = (e: React.PointerEvent) => {
    // A press let go outside the list never ended here.
    press.current = null;
    setDrag(null);
    if (e.pointerType === "touch" || e.button !== 0 || profiles.length < 2 || collapsed) return;
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-console-tab]");
    if (!row || target.closest("[data-console-menu]")) return;
    press.current = { id: row.dataset.consoleTab ?? "", y: e.clientY, pointer: e.pointerId, dragging: false, to: -1 };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    if (!p.dragging) {
      if (!isDrag(p.y, e.clientY)) return;
      p.dragging = true;
      setMenu(null);
      // Moves keep coming when the pointer leaves the list.
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // The pointer is already gone: the drag ends with the next event.
      }
    }
    const list = e.currentTarget as HTMLElement;
    const box = list.getBoundingClientRect();
    if (e.clientY < box.top + 20) list.scrollTop -= 10;
    else if (e.clientY > box.bottom - 20) list.scrollTop += 10;
    const centers = Array.from(list.querySelectorAll<HTMLElement>("[data-console-tab]")).map((el) => {
      const r = el.getBoundingClientRect();
      return (r.top + r.bottom) / 2;
    });
    p.to = dropTarget(centers, e.clientY);
    setDrag((d) => (d?.id === p.id && d.to === p.to ? d : { id: p.id, to: p.to }));
  };
  const endPress = (e: React.PointerEvent, drop: boolean) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    press.current = null;
    if (!p.dragging) {
      // Pressed on a row and let go just beside it (a hand that slipped a pixel or two): no click
      // reaches the row, but it was meant.
      if (drop && !(e.target as HTMLElement).closest?.(`[data-console-tab="${CSS.escape(p.id)}"]`)) pick(p.id);
      return;
    }
    swallowClick.current = true;
    // Cleared after the click this release makes (if it makes one).
    setTimeout(() => {
      swallowClick.current = false;
    }, 0);
    const from = profiles.findIndex((x) => x.id === p.id);
    if (drop && from >= 0 && p.to >= 0 && p.to !== from) reorder(from, p.to);
    // Let go in its own place: a click that wobbled, so it picks.
    else if (drop) pick(p.id);
    setDrag(null);
  };

  const add = () => navigate("/connection?add=1");
  const menuProfile = menu ? profiles.find((p) => p.id === menu.id) : undefined;
  const menuIndex = menuProfile ? profiles.indexOf(menuProfile) : -1;

  if (profiles.length === 0) {
    return (
      <div className={collapsed ? "flex justify-center" : "mx-4 mb-1"}>
        <button
          type="button"
          onClick={add}
          title={tr("cs_add_title", undefined, "Add a PS5")}
          aria-label={tr("cs_add_title", undefined, "Add a PS5")}
          data-testid="roster-add"
          className="flex min-h-12 w-full items-center justify-center gap-2 rounded-[var(--radius-card)] border border-dashed border-[var(--color-border-strong)] px-3 text-sm font-medium text-[var(--color-accent-bright)] hover:bg-[var(--color-accent-soft)]"
        >
          <Plus size={16} aria-hidden />
          {!collapsed && tr("cs_add_title", undefined, "Add a PS5")}
        </button>
      </div>
    );
  }

  return (
    <div className={collapsed ? "px-2" : "mx-3 mb-1"} data-testid="console-switcher">
      <ul
        ref={listRef}
        aria-label={tr("console_switcher_title", undefined, "Your PS5s")}
        className={`flex select-none flex-col overflow-y-auto overflow-x-hidden [overscroll-behavior:contain] ${
          collapsed ? "max-h-[13rem] items-center gap-2 py-1.5" : "max-h-[17rem] gap-1 p-1"
        }`}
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
          collapsed ? (
            <li key={p.id}>
              <BadgeButton p={p} active={p.id === activeId} size={38} onPick={() => pick(p.id)} />
            </li>
          ) : renaming === p.id ? (
            <li key={p.id}>
              <ConsoleNameEditor
                name={p.name}
                host={p.host}
                onSave={(name) => endRename(p.id, name)}
                onCancel={() => endRename(p.id)}
                className="max-w-full"
                testId="console-rename-editor"
              />
            </li>
          ) : (
            <ConsoleRow
              key={p.id}
              p={p}
              active={p.id === activeId}
              dragging={drag?.id === p.id}
              dropHere={!!drag && drag.id !== p.id && drag.to === index}
              menuOpen={menu?.id === p.id}
              shortcut={profiles.length > 1 && index < 9 ? index + 1 : 0}
              onPick={() => pick(p.id)}
              onMenu={(anchor, returnTo) => setMenu((m) => (m?.id === p.id ? null : { id: p.id, anchor, returnTo }))}
            />
          ),
        )}
      </ul>
      {menu && menuProfile && (
        <RowMenu
          anchor={menu.anchor}
          items={consoleMenuItems({
            tr,
            index: menuIndex,
            count: profiles.length,
            onRename: () => setRenaming(menuProfile.id),
            onMove: (to) => reorder(menuIndex, to),
            onAdd: add,
            onRemove: () => void askRemove(menuProfile),
          })}
          onClose={closeMenu}
        />
      )}
      {removeDialog && typeof document !== "undefined" && createPortal(removeDialog, document.body)}
    </div>
  );
}

/** Another console as its badge alone: one press switches. */
function BadgeButton({ p, active, size, onPick }: { p: PS5Profile; active: boolean; size: number; onPick: () => void }) {
  const tr = useTr();
  const now = useConsoleNow(p.host);
  const label = active ? p.name : tr("console_switch_to", { name: p.name }, "Switch to {name}");
  return (
    <button
      type="button"
      onClick={onPick}
      aria-current={active ? "true" : undefined}
      aria-label={`${label}, ${now.text}`}
      title={`${label}\n${now.text}`}
      data-console-id={p.id}
      className={`console-badge ${active ? "is-active" : ""}`}
    >
      <ConsoleAvatar host={p.host} name={p.name} size={size} />
    </button>
  );
}

/** The phone's: the console on show by name, the others as badges, and the whole list on a tap. */
export function ConsoleSwitcherBar() {
  const tr = useTr();
  const navigate = useNavigate();
  const profiles = useRosterStore((s) => s.profiles);
  const setActive = useRosterStore((s) => s.setActive);
  const active = useActiveProfile();
  const [open, setOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  if (!active) return null;
  // Beside the name there is room for one, two in the apps (the web page has a reload button
  // there). More than that would leave no name: they are in the list.
  const others = profiles.filter((p) => p.id !== active.id);
  const room = isTauriEnv() ? 2 : 1;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1" data-testid="console-switcher-bar">
      <ActiveName p={active} open={open} onOpen={() => setOpen(true)} />
      {(others.length <= room ? others : []).map((p) => (
        <BadgeButton key={p.id} p={p} active={false} size={32} onPick={() => setActive(p.id)} />
      ))}
      {open && (
        <Modal open onClose={() => setOpen(false)} title={tr("console_switcher_title", undefined, "Your PS5s")} variant="sheet" bodyClassName="">
          <div className="p-3" data-testid="console-sheet">
            <ul className="space-y-1.5">
              {profiles.map((p) => (
                <SheetRow
                  key={p.id}
                  p={p}
                  active={p.id === active.id}
                  onPick={() => {
                    setOpen(false);
                    if (p.id === active.id) navigate(`/connection?console=${encodeURIComponent(p.id)}`);
                    else setActive(p.id);
                  }}
                />
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap gap-2 border-t border-[var(--color-border)] pt-3">
              <button
                type="button"
                className="chip min-h-11 flex-1 justify-center gap-2 px-4 text-sm"
                data-testid="roster-add"
                onClick={() => {
                  setOpen(false);
                  navigate("/connection?add=1");
                }}
              >
                <Plus size={16} aria-hidden />
                {tr("cs_add_title", undefined, "Add a PS5")}
              </button>
              <button
                type="button"
                className="chip min-h-11 flex-1 justify-center gap-2 px-4 text-sm"
                data-testid="roster-manage"
                onClick={() => {
                  setOpen(false);
                  setManaging(true);
                }}
              >
                <ListOrdered size={16} aria-hidden />
                {tr("roster_manage", undefined, "Manage PS5s")}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {managing &&
        typeof document !== "undefined" &&
        createPortal(<ManageConsolesModal onClose={() => setManaging(false)} />, document.body)}
    </div>
  );
}

function ActiveName({ p, open, onOpen }: { p: PS5Profile; open: boolean; onOpen: () => void }) {
  const now = useConsoleNow(p.host);
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-current="true"
      data-console-id={p.id}
      data-testid="roster-picker-trigger"
      className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-full pe-2 text-start"
    >
      <ConsoleAvatar host={p.host} name={p.name} size={36} />
      <span className="min-w-0">
        <span className="flex items-center gap-1">
          <span dir="auto" className="min-w-0 truncate text-[0.9375rem] font-semibold leading-tight tracking-[-0.01em]">
            {p.name}
          </span>
          <ChevronDown size={14} aria-hidden className="shrink-0 text-[var(--color-muted)]" />
        </span>
        <span className="block truncate text-xs tabular-nums leading-tight text-[var(--color-muted)]" data-testid="console-now">
          {now.text}
        </span>
      </span>
    </button>
  );
}

function SheetRow({ p, active, onPick }: { p: PS5Profile; active: boolean; onPick: () => void }) {
  const now = useConsoleNow(p.host);
  return (
    <li>
      <button
        type="button"
        onClick={onPick}
        aria-current={active ? "true" : undefined}
        data-sheet-console={p.id}
        className={`console-row w-full ${active ? "is-active" : ""} !min-h-16 !gap-3 !px-3`}
      >
        <ConsoleAvatar host={p.host} name={p.name} size={42} />
        <span className="min-w-0 flex-1 text-start">
          <span dir="auto" className="block truncate text-base font-semibold rtl:[text-align:right]">
            {p.name}
          </span>
          <span className="block truncate text-sm tabular-nums text-[var(--color-muted)]">{now.text}</span>
        </span>
        {active && <Check size={18} aria-hidden className="me-1 shrink-0 text-[var(--color-good)]" />}
      </button>
    </li>
  );
}
