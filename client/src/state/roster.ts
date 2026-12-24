import { create } from "zustand";
import { useConnectionStore } from "./connection";
import { useRunningAppsStore } from "./runningApps";
import { useFsClipboardStore, evictFsClipboard } from "./fsClipboard";
import { useUploadStore, evictUploadDraft } from "./upload";
import { evictPkgLibraryStore } from "./pkgLibrary";
import { cleanConsoleAddress, hostOf } from "../lib/addr";
import { gamesApi } from "../api/games";
import { setConsoleKeyResolver } from "./tasks";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { withChosen, withPairing, withoutRpUser, type RpUsersPatch } from "../lib/rpUsers";
import type { KeepPs5AwakeMode } from "./uploadSettings";

/**
 * Multi-PS5 roster.
 *
 * Lets a user maintain named profiles for multiple consoles
 * (living-room PS5, bedroom PS5, dev console) and switch between
 * them in one click — instead of retyping the IP every time and
 * losing the previous host's per-console state.
 *
 * Storage strategy: localStorage. Same as `connection.ts::host` so
 * the roster is available synchronously during first paint without
 * waiting for a Tauri round-trip. The on-disk settings.json mirror
 * (`state/userConfig.ts`) snapshots ps5_host but not the full
 * roster yet — that's a follow-up if/when we want roster sync
 * across machines.
 *
 * Migration: on first load, if a host is set in connection store
 * but no roster exists, seed the roster with one entry pointing at
 * that host. Existing single-PS5 users get a transparent upgrade
 * with no manual setup.
 *
 * Why a separate store from connection.ts: keeps the connection
 * store focused on "current PS5's live state" (probe results,
 * version, kernel) while the roster owns "the list of known
 * consoles." Switching active profile mutates connection.host;
 * everything downstream of it (probes, status pills, payload
 * version) re-fires naturally via the existing reactive flow.
 */

const ROSTER_STORAGE_KEY = "ps5upload.roster.v1";

export interface PS5Profile {
  /** Stable id; UUID generated on creation. Used as the React key
   *  and as the lookup key when activating a profile. */
  id: string;
  /** User-visible name, e.g. "Living-room PS5". */
  name: string;
  /** IP address. Same shape as `connection.host`. */
  host: string;
  /** Last-seen kernel.version string. Cached so the roster row can
   *  show firmware without a probe round-trip. Updated by
   *  AppShell's status poller via `noteSeen`. */
  last_seen_kernel?: string | null;
  /** Last-seen ps5upload payload version string. Cached so the row
   *  shows "v2.2.61" without forcing a probe. */
  last_seen_payload?: string | null;
  /** Unix seconds; last time this profile's host successfully
   *  responded to a probe. Surfaces "stale: not seen in 3 weeks"
   *  in the row. */
  last_seen_at?: number | null;
  /** Free-text note set by the user. Useful for things like
   *  "9.00 firmware, do NOT update" or "test box, fan loud at idle".
   *  No length limit at the type level; UI textarea soft-limits to
   *  ~500 chars to keep the picker tooltip legible. */
  notes?: string | null;
  /** `user-credential` for waking this console from standby.
   *
   *  Waking is the one power action that cannot go through the payload, since
   *  the payload is not running while the console sleeps. It goes over Sony's
   *  discovery protocol instead, which requires this value — captured by the
   *  user from the PS Remote Play app. A profile without one is not offered a
   *  Wake button, because pressing it could do nothing. */
  wake_credential?: string | null;
  /** Full Remote Play session keys, for waking *into the user* rather than
   *  the sign-in screen. A bare wake powers the console on but leaves it at
   *  user-select; establishing a control session with these signs the user
   *  in. Both are hex; they come together from a pairing (harvested the same
   *  way as the wake credential). Optional — a profile with only a
   *  wake_credential still wakes, just to user-select. */
  wake_regist_key?: string | null;
  wake_rp_key?: string | null;
  /** Every PS5 user this console is paired as (one pairing per user, lib/rpUsers.ts). The keys
   *  above are always one of these: the chosen user's, the one Start and Wake use. Absent on a
   *  console paired before 11.5, whose keys above read as its one user. */
  rp_users?: RpUser[] | null;
  /** This console's own settings (Settings › This PS5, state/consoleSettings.ts). A setting left
   *  out reads the app-wide default, the value the setting had before it became per console.
   *  Shared with the profile: the engine's console list and every device that uses the console
   *  (mesh `c:<address>:settings`). */
  settings?: Partial<ConsoleSettings> | null;
}

/** The settings that belong to one console rather than to the app (Settings › This PS5). */
export interface ConsoleSettings {
  /** Wake this PS5 from rest mode when an upload is waiting for it. */
  wake_for_uploads: boolean;
  /** Reset this PS5's auto-standby timer: never, during work, or while connected. */
  keep_awake_mode: KeepPs5AwakeMode;
  /** Put this PS5 in rest mode when its upload queue finishes. */
  rest_after_upload: boolean;
  /** Run Quick bring-up on this PS5 by itself once its loader is up (#479). */
  auto_bring_up: boolean;
  /** Send the helper to this PS5 again by itself after rest mode or a network drop. Off unless the
   *  person switched it on (#903). Until 14.0.0 it was `auto_redeploy_on_wake`, on by default, and
   *  that default was copied into every console: state/consoleSettings `chosenReconnect`. */
  reconnect_after_rest: boolean;
  /** Replace an older helper on this PS5 with this app's by itself, when nothing runs there
   *  (lib/helperAutoUpdate). */
  auto_update_helper: boolean;
  /** Allow the install-by-file-path last resort on this PS5 (firmware dependent). */
  install_path_fallback: boolean;
}

/** One PS5 user a console is paired as. Secret: the same keys as a profile's own. */
export interface RpUser {
  /** The user's PSN account id as paired (base64 of 8 bytes); empty when not known. */
  account_id?: string;
  /** The user's name on the console, for showing; empty when not known. */
  name?: string;
  wake_credential?: string | null;
  wake_regist_key: string;
  wake_rp_key: string;
}

interface RosterState {
  profiles: PS5Profile[];
  /** Id of the currently-active profile. The store's `host` value
   *  in `connection.ts` mirrors this profile's host; switching here
   *  updates the connection store via `setActive`. */
  active_id: string | null;
  setActive: (id: string) => void;
  add: (input: { name: string; host: string }) => string;
  remove: (id: string) => void;
  /** Give a console a new name: trimmed and cut to CONSOLE_NAME_MAX; an empty name brings back the
   *  default one ("PS5 (address)"). Saved like every roster change, so it reaches the engine's
   *  console list and every device that shares it (state/rosterShare.ts). */
  rename: (id: string, name: string) => void;
  updateHost: (id: string, host: string) => void;
  setNotes: (id: string, notes: string) => void;
  /** Move a console to a new position in the roster.
   *
   *  Roster array order IS the user's order: the console tab strip and the
   *  roster picker both map over `profiles`, so reordering here reorders both
   *  without either knowing about it. Out-of-range indices are ignored rather
   *  than clamped — a drag that ends nowhere should do nothing, not silently
   *  move the row somewhere the user did not drop it. */
  reorder: (from: number, to: number) => void;
  /** Store the credential that lets this console be woken from standby. */
  setWakeCredential: (id: string, credential: string) => void;
  /** Store or clear the sign-in keys (both hex, or both empty to clear: every paired user goes). */
  setWakeSessionKeys: (id: string, registKey: string, rpKey: string) => void;
  /** Keep a new pairing as one of the console's users, and choose it (lib/rpUsers.ts). */
  addRpPairing: (id: string, user: RpUser) => void;
  /** Start and wake as this paired user (by its regist key) from now on. */
  chooseRpUser: (id: string, registKey: string) => void;
  /** Forget one paired user (by its regist key). */
  removeRpUser: (id: string, registKey: string) => void;
  /** Change some of this console's own settings (state/consoleSettings.ts). */
  setConsoleSettings: (id: string, patch: Partial<ConsoleSettings>) => void;
  /** Write several consoles' settings at once (the one-time migration), keyed by profile id. */
  fillConsoleSettings: (byId: Record<string, Partial<ConsoleSettings>>) => void;
  /** Take the console list another browser saved (the self-hosted web UI keeps it in the engine,
   *  `state/rosterShare.ts`): this browser's last-seen cache is kept per console, and the
   *  selected console stays selected while it still exists. */
  replaceShared: (profiles: PS5Profile[]) => void;
  /** One entry per console address (8.0.1): the same PS5 added on two devices came back twice
   *  through the 8.0.0 mesh share. The selected entry (else the first) is kept, filled in from
   *  the others. Returns how many entries went. */
  dedupeByHost: () => number;
  /** Called by AppShell's status poller when a probe lands a fresh
   *  kernel/payload pair, so the roster row stays current without
   *  the user opening Settings. */
  noteSeen: (
    id: string,
    patch: {
      kernel?: string | null;
      payload?: string | null;
    },
  ) => void;
}

function loadStored(): { profiles: PS5Profile[]; active_id: string | null } {
  if (typeof window === "undefined") return { profiles: [], active_id: null };
  try {
    const raw = safeGetItem(ROSTER_STORAGE_KEY);
    if (!raw) return { profiles: [], active_id: null };
    const parsed = JSON.parse(raw) as {
      profiles?: PS5Profile[];
      active_id?: string | null;
    };
    return {
      profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
      active_id: typeof parsed.active_id === "string" ? parsed.active_id : null,
    };
  } catch {
    return { profiles: [], active_id: null };
  }
}

/**
 * Move a profile within the roster, or return null when the move is a no-op.
 *
 * Roster array order IS the user's order — the console tab strip and the
 * roster picker both map over `profiles`, so this one function reorders both.
 * Returns null rather than a copy for an out-of-range or same-position move so
 * the caller can skip the state write entirely: a drag released outside the
 * list should do nothing, not re-render and re-persist an identical array.
 */
export function reorderProfiles(
  profiles: readonly PS5Profile[],
  from: number,
  to: number,
): PS5Profile[] | null {
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= profiles.length ||
    to >= profiles.length
  ) {
    return null;
  }
  const next = profiles.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** The longest name a console takes (characters): the tab and the picker cut a long one anyway,
 *  and a pasted paragraph would make every place that shows it unreadable. */
export const CONSOLE_NAME_MAX = 64;

/** The name a console gets when it has none of its own. */
export function defaultConsoleName(host: string): string {
  return `PS5 (${host})`;
}

/** What a typed name saves as: trimmed, at most CONSOLE_NAME_MAX characters (a character is not
 *  cut in half), and the default name when nothing is left (#1061). */
export function consoleName(typed: string, host: string): string {
  const cut = Array.from(typed.trim()).slice(0, CONSOLE_NAME_MAX).join("").trim();
  return cut || defaultConsoleName(host);
}

function persist(profiles: PS5Profile[], active_id: string | null) {
  if (typeof window === "undefined") return;
  try {
    safeSetItem(
      ROSTER_STORAGE_KEY,
      JSON.stringify({ profiles, active_id }),
    );
  } catch {
    // Quota exceeded / private mode — best-effort persistence.
  }
}

function genId(): string {
  // Avoid pulling in uuid for one-off id minting; crypto.randomUUID
  // is widely supported in Tauri's webview as of v2 (Edge WebView2,
  // WebKit 16+, recent webkit2gtk).
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  // Fallback for ancient webkit2gtk builds — RFC 4122-ish, not
  // cryptographically strong but unique enough for our scope.
  return (
    "p_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
  );
}

/**
 * One entry per console address, in first-seen order. `prefer` (the selected console) is kept
 * when it is one of the copies, else the first copy. The kept entry takes what it lacks (a name,
 * notes, wake keys) from the others. Entries without an address are kept as they are.
 */
export function collapseByHost<T extends Pick<PS5Profile, "id" | "host" | "name" | "notes" | "wake_credential" | "wake_regist_key">>(
  profiles: readonly T[],
  prefer: string | null = null,
): T[] {
  const groups = new Map<string, T[]>();
  const order: (string | T)[] = [];
  for (const p of profiles) {
    const key = hostOf(p.host);
    if (!key) {
      order.push(p);
      continue;
    }
    const g = groups.get(key);
    if (g) g.push(p);
    else {
      groups.set(key, [p]);
      order.push(key);
    }
  }
  return order.map((o) => {
    if (typeof o !== "string") return o;
    const g = groups.get(o)!;
    const keep = g.find((p) => p.id === prefer) ?? g[0];
    const out = { ...keep };
    for (const other of g) {
      if (other === keep) continue;
      for (const k of Object.keys(other) as (keyof T)[]) {
        if ((out[k] === undefined || out[k] === null || out[k] === "") && other[k] != null && other[k] !== "")
          out[k] = other[k];
      }
    }
    return out;
  });
}

/** One profile's paired users changed by `change` (null: nothing to change), kept. */
function patchRpUsers(
  set: (fn: (st: RosterState) => Partial<RosterState>) => void,
  id: string,
  change: (p: PS5Profile) => RpUsersPatch | null,
) {
  set((st) => {
    let changed = false;
    const profiles = st.profiles.map((p) => {
      if (p.id !== id) return p;
      const patch = change(p);
      if (!patch) return p;
      changed = true;
      return { ...p, ...patch };
    });
    if (!changed) return {};
    persist(profiles, st.active_id);
    return { profiles };
  });
}

const initial = loadStored();

/** How old `last_seen_at` may get before a successful probe refreshes it. */
export const SEEN_REFRESH_S = 5 * 60;

export const useRosterStore = create<RosterState>((set, get) => ({
  profiles: initial.profiles,
  active_id: initial.active_id,
  setActive: (id) => {
    const profile = get().profiles.find((p) => p.id === id);
    if (!profile) return;
    set({ active_id: id });
    persist(get().profiles, id);
    // Drop the previously-active console's running-apps set so
    // Library rows don't briefly show "running" badges keyed to
    // the wrong PS5. RunningAppsPanel will repopulate after the
    // first poll on the new host.
    useRunningAppsStore.getState().clearForHostChange(profile.host);
    // The FS cut/copy clipboard holds paths from the PREVIOUS console — a
    // paste after switching would target the new console with the old one's
    // paths. Stash/restore it per console so a cut/copy survives a round-trip
    // switch but never pastes one console's paths onto another. Before setHost.
    useFsClipboardStore.getState().switchToHost(profile.host);
    // (Library is per-console now — `useLibraryStore` is keyed byHost, so the
    // new console shows its own slot immediately and there's nothing to clear.
    // The wrong-target window the old clear-on-switch guarded against is gone.)
    // Stash THIS console's upload draft and restore the target console's, so a
    // switch preserves each PS5's in-progress upload (picked file + options).
    // Must run BEFORE setHost (the connection store must still hold the old
    // host the current draft belongs to).
    useUploadStore.getState().switchToHost(profile.host);
    // Sync connection store. AppShell's host-watcher kicks off
    // probes against the new host, populating
    // payloadStatus/payloadVersion/ps5Kernel naturally.
    useConnectionStore.getState().setHost(profile.host);
  },
  add: ({ name, host }) => {
    const id = genId();
    const profile: PS5Profile = {
      id,
      name: name.trim() || defaultConsoleName(host.trim()),
      host: host.trim(),
      last_seen_at: null,
      last_seen_kernel: null,
      last_seen_payload: null,
    };
    const next = [...get().profiles, profile];
    // First profile becomes active automatically — single-PS5 users
    // never need to think about the active selection.
    const next_active = get().active_id ?? id;
    set({ profiles: next, active_id: next_active });
    persist(next, next_active);
    if (next_active === id) {
      useConnectionStore.getState().setHost(profile.host);
    }
    return id;
  },
  reorder: (from, to) => {
    const next = reorderProfiles(get().profiles, from, to);
    if (!next) return;
    set({ profiles: next });
    persist(next, get().active_id);
  },
  remove: (id) => {
    const removed = get().profiles.find((p) => p.id === id);
    const next = get().profiles.filter((p) => p.id !== id);
    // The removed host is "orphaned" (safe to evict its per-console state) only
    // if no remaining profile still points at that bare host — two profiles can
    // share an IP.
    const hostOrphaned = (h: string) =>
      !next.some((p) => hostOf(p.host) === hostOf(h));
    // The pkg-library store is NOT re-created by switchToHost below, so it's
    // safe to evict up front.
    if (removed && hostOrphaned(removed.host)) {
      evictPkgLibraryStore(removed.host);
    }
    let next_active = get().active_id;
    if (next_active === id) {
      next_active = next[0]?.id ?? null;
      if (next[0]) {
        // Removing the active console promotes another one — tear down the
        // removed console's per-host state exactly like setActive() does, so
        // the newly-active console doesn't inherit stale running-apps badges,
        // FS clipboard paths, or Library entries from the one just deleted.
        useRunningAppsStore.getState().clearForHostChange(next[0].host);
        // Restore the promoted console's own clipboard + upload draft.
        useFsClipboardStore.getState().switchToHost(next[0].host);
        useUploadStore.getState().switchToHost(next[0].host);
        useConnectionStore.getState().setHost(next[0].host);
      } else {
        // The last console: no console is selected now. Left on the removed address, the app
        // went on polling it, and the next launch added it back as a console (the roster is
        // seeded from a stored address when it is empty).
        useConnectionStore.getState().setHost("");
      }
    }
    // Evict the removed host's upload draft + FS clipboard AFTER the promotion
    // above. switchToHost stashes the CURRENT console's draft/clipboard under
    // connection.host — which is still the REMOVED host until setHost() runs in
    // that block. Evicting first would let switchToHost immediately re-stash the
    // removed console's state, so a future console reusing the same IP would
    // wrongly inherit it. Doing it here clears that just-created stash.
    if (removed && hostOrphaned(removed.host)) {
      evictUploadDraft(removed.host);
      evictFsClipboard(removed.host);
    }
    set({ profiles: next, active_id: next_active });
    persist(next, next_active);
  },
  rename: (id, name) => {
    const current = get().profiles.find((p) => p.id === id);
    if (!current) return;
    const wanted = consoleName(name, current.host);
    if (wanted === current.name) return;
    const next = get().profiles.map((p) => (p.id === id ? { ...p, name: wanted } : p));
    set({ profiles: next });
    persist(next, get().active_id);
  },
  updateHost: (id, host) => {
    const oldHost = get().profiles.find((p) => p.id === id)?.host;
    const trimmed = host.trim();
    // Only a change of the BARE host counts — re-pointing 1.2.3.4 to
    // 1.2.3.4 with a port is the same console and must not wipe its history.
    const hostChanged = !!oldHost && hostOf(oldHost) !== hostOf(trimmed);
    const next = get().profiles.map((p) =>
      p.id === id
        ? {
            ...p,
            host: trimmed,
            // The cached kernel/payload/last-seen describe the console that
            // WAS at the old address. The roster row renders them next to the
            // NEW address, so after re-pointing, the UI confidently showed the
            // new console on the old console's firmware — and looked "already
            // checked" when it had never been probed. Clear them; the next
            // probe refills them. (#276 follow-up.)
            ...(hostChanged
              ? {
                  last_seen_kernel: null,
                  last_seen_payload: null,
                  last_seen_at: null,
                }
              : {}),
            // Keep an auto-generated name in step with the address, so the
            // sidebar can't read "PS5 (192.168.1.10)" while pointing at .99.
            // A name the user chose themselves is left alone.
            ...(hostChanged && oldHost && p.name === `PS5 (${oldHost})`
              ? { name: `PS5 (${trimmed})` }
              : {}),
          }
        : p,
    );
    // Re-pointing a profile at a new IP orphans the old IP's pkg-library
    // store; evict it (unless another profile still uses that bare host) so
    // it can't resurface stale state if that IP is reused later.
    if (
      oldHost &&
      hostOf(oldHost) !== hostOf(host.trim()) &&
      !next.some((p) => hostOf(p.host) === hostOf(oldHost))
    ) {
      evictPkgLibraryStore(oldHost);
      // Drop the now-orphaned old-IP stashes; the ACTIVE draft + clipboard are
      // kept below (this is the same console with a new address, so its
      // in-progress upload and cut/copy should follow the profile).
      evictUploadDraft(oldHost);
      evictFsClipboard(oldHost);
    }
    set({ profiles: next });
    persist(next, get().active_id);
    if (get().active_id === id) {
      // Re-pointing the active profile at a different IP: clear only the live,
      // address-tied state (running-apps badges) so a stale Unmount can't
      // target the wrong PS5. The upload DRAFT and the cut/copy CLIPBOARD are
      // deliberately KEPT — it's the same console, so they follow it to the new
      // address (the clipboard holds PS5-side paths, valid regardless of IP).
      useRunningAppsStore.getState().clearForHostChange(host.trim());
      useConnectionStore.getState().setHost(host.trim());
    }
  },
  setNotes: (id, notes) => {
    const trimmed = notes.length > 2000 ? notes.slice(0, 2000) : notes;
    const next = get().profiles.map((p) =>
      p.id === id ? { ...p, notes: trimmed } : p,
    );
    set({ profiles: next });
    persist(next, get().active_id);
  },

  setWakeSessionKeys: (id, registKey, rpKey) => {
    const rk = registKey.trim().toLowerCase();
    const rp = rpKey.trim().toLowerCase();
    set((st) => {
      const profiles = st.profiles.map((p) =>
        p.id === id
          ? {
              ...p,
              wake_regist_key: rk || null,
              wake_rp_key: rp || null,
              // Cleared: the console is unpaired, for every user.
              ...(!rk && !rp ? { rp_users: null } : {}),
            }
          : p,
      );
      persist(profiles, st.active_id);
      return { profiles };
    });
  },

  addRpPairing: (id, user) => patchRpUsers(set, id, (p) => withPairing(p, user)),
  chooseRpUser: (id, registKey) => patchRpUsers(set, id, (p) => withChosen(p, registKey)),
  removeRpUser: (id, registKey) => patchRpUsers(set, id, (p) => withoutRpUser(p, registKey)),

  setConsoleSettings: (id, patch) => {
    set((st) => {
      let changed = false;
      const profiles = st.profiles.map((p) => {
        if (p.id !== id) return p;
        const cur = p.settings ?? {};
        const next = { ...cur, ...patch };
        if (JSON.stringify(next) === JSON.stringify(cur)) return p;
        changed = true;
        return { ...p, settings: next };
      });
      if (!changed) return {};
      persist(profiles, st.active_id);
      return { profiles };
    });
  },
  fillConsoleSettings: (byId) => {
    set((st) => {
      let changed = false;
      const profiles = st.profiles.map((p) => {
        const fill = byId[p.id];
        if (!fill) return p;
        changed = true;
        return { ...p, settings: { ...(p.settings ?? {}), ...fill } };
      });
      if (!changed) return {};
      persist(profiles, st.active_id);
      return { profiles };
    });
  },

  setWakeCredential: (id, credential) => {
    const clean = credential.trim();
    set((st) => {
      const profiles = st.profiles.map((p) =>
        p.id === id ? { ...p, wake_credential: clean || null } : p,
      );
      persist(profiles, st.active_id);
      return { profiles };
    });
  },
  replaceShared: (incoming) => {
    const mine = new Map(get().profiles.map((p) => [p.id, p]));
    const next = incoming.map((p) => {
      const local = mine.get(p.id);
      const sameHost = local && hostOf(local.host) === hostOf(p.host);
      return {
        ...p,
        last_seen_at: sameHost ? (local.last_seen_at ?? null) : null,
        last_seen_kernel: sameHost ? (local.last_seen_kernel ?? null) : null,
        last_seen_payload: sameHost ? (local.last_seen_payload ?? null) : null,
      };
    });
    const activeId = get().active_id;
    const oldActive = activeId ? mine.get(activeId) : undefined;
    const newActive = next.find((p) => p.id === activeId);
    set({ profiles: next });
    persist(next, get().active_id);
    if (!newActive) {
      // The selected console was removed elsewhere: select the first one, as remove() does.
      if (next[0]) get().setActive(next[0].id);
      else {
        set({ active_id: null });
        persist(next, null);
        // No console left: none is selected (see remove()).
        useConnectionStore.getState().setHost("");
      }
    } else if (oldActive && newActive.host !== oldActive.host) {
      // Re-pointed elsewhere: follow it, as updateHost() does for the active console.
      useRunningAppsStore.getState().clearForHostChange(newActive.host);
      useConnectionStore.getState().setHost(newActive.host);
    }
  },
  dedupeByHost: () => {
    const { profiles, active_id } = get();
    const next = collapseByHost(profiles, active_id);
    const removed = profiles.length - next.length;
    if (removed === 0) return 0;
    const keepActive = next.some((p) => p.id === active_id);
    // The selected console was a duplicate: select the entry kept for its address.
    const activeHost = profiles.find((p) => p.id === active_id)?.host;
    const nextActive = keepActive
      ? active_id
      : (next.find((p) => activeHost && hostOf(p.host) === hostOf(activeHost))?.id ?? next[0]?.id ?? null);
    set({ profiles: next, active_id: nextActive });
    persist(next, nextActive);
    return removed;
  },
  noteSeen: (id, patch) => {
    const now = Math.floor(Date.now() / 1000);
    // Every status poll lands here (every 10 s per console). A new array re-renders every screen
    // holding `profiles` and rewrites the roster, and "last seen" reads in minutes: only a new
    // firmware or helper version, or a stamp gone stale, is worth that.
    const seen = get().profiles.find((p) => p.id === id);
    if (
      seen &&
      seen.last_seen_at != null &&
      now - seen.last_seen_at < SEEN_REFRESH_S &&
      now >= seen.last_seen_at &&
      (patch.kernel === undefined || patch.kernel === seen.last_seen_kernel) &&
      (patch.payload === undefined || patch.payload === seen.last_seen_payload)
    ) {
      return;
    }
    const next = get().profiles.map((p) =>
      p.id === id
        ? {
            ...p,
            last_seen_at: now,
            last_seen_kernel:
              patch.kernel !== undefined ? patch.kernel : p.last_seen_kernel,
            last_seen_payload:
              patch.payload !== undefined ? patch.payload : p.last_seen_payload,
          }
        : p,
    );
    set({ profiles: next });
    persist(next, get().active_id);
  },
}));

/**
 * Pure: the friendly console name for a bare host/IP, given the roster.
 * Falls back to the bare host when no profile matches or the matched
 * profile has no name. Port-tolerant: callers may pass an `ip:port`
 * addr and it's stripped via `hostOf`.
 *
 * Used to label upload/install queue rows with WHICH console each job
 * targets — every queue item already carries an `addr`, but the roster
 * is keyed by profile id/host, so a queue item can't show a name
 * without this reverse lookup. Pure (roster passed in) so it unit-tests
 * without a store or a PS5.
 */
export function profileNameForHost(
  host: string,
  profiles: PS5Profile[],
): string {
  const bare = hostOf(host);
  if (!bare) return host;
  const match = profiles.find((p) => hostOf(p.host) === bare);
  return match?.name?.trim() || bare;
}

/** Pure: the stable console identity (profile id) for a host, when it is in the roster. */
export function profileIdForHost(
  host: string,
  profiles: PS5Profile[],
): string | undefined {
  const bare = hostOf(host);
  if (!bare) return undefined;
  return profiles.find((p) => hostOf(p.host) === bare)?.id;
}

/** Pure: the console name a task shows under. The task's console identity wins over its address,
 *  so a transfer stays under the console it ran on even when two profiles share an address or the
 *  profile's IP was edited since. Tasks without an identity fall back to the address. */
export function profileNameForTask(
  task: { consoleId: string; consoleKey?: string },
  profiles: PS5Profile[],
): string {
  if (task.consoleKey) {
    const byKey = profiles.find((p) => p.id === task.consoleKey);
    if (byKey) return byKey.name?.trim() || hostOf(byKey.host);
  }
  return profileNameForHost(task.consoleId, profiles);
}

/** Pure: friendly console name for an `ip:port` transfer/mgmt addr. */
export function profileNameForAddr(
  addr: string,
  profiles: PS5Profile[],
): string {
  return profileNameForHost(addr, profiles);
}

/** Reactive hook: the console label for a queue item's `addr`. Re-renders
 *  when the roster changes (e.g. the user renames a console). */
export function useConsoleLabel(addr: string): string {
  return useRosterStore((s) => profileNameForAddr(addr, s.profiles));
}

/**
 * Per-console accent palette. With two consoles both mid-upload, names
 * alone are easy to confuse at a glance (especially defaults like
 * "PS5 (192.168.1.50)" vs "PS5 (192.168.1.51)") — a stable color per
 * console gives every attribution surface (tab strip, activity rows,
 * status dots) a second, pre-attentive identity channel.
 *
 * Mid-tones that read on every theme.
 */
const CONSOLE_ACCENTS = [
  "#3b82f6", // blue
  "#a855f7", // violet
  "#f59e0b", // amber
  "#10b981", // emerald
  "#ec4899", // pink
  "#06b6d4", // cyan
  "#ef4444", // red
  "#84cc16", // lime
];

/** Each console's colour, by roster id. It goes with the console, not with its place in the list:
 *  moving one must not swap the colours people know them by. No two have the same one while there
 *  are colours left, and every device with the same list gives the same ones. */
function consoleAccents(profiles: readonly PS5Profile[]): Record<string, string> {
  const n = CONSOLE_ACCENTS.length;
  const taken = new Set<number>();
  const out: Record<string, string> = {};
  for (const id of profiles.map((p) => p.id).sort()) {
    if (taken.size === n) taken.clear();
    let at = 0;
    for (const ch of id) at = (at * 31 + ch.codePointAt(0)!) >>> 0;
    at %= n;
    while (taken.has(at)) at = (at + 1) % n;
    taken.add(at);
    out[id] = CONSOLE_ACCENTS[at];
  }
  return out;
}

/** Pure: the accent color for a host/addr, or null when the host isn't
 *  in the roster. Port-tolerant like `profileNameForHost`. */
export function profileAccentForHost(
  host: string,
  profiles: PS5Profile[],
): string | null {
  const bare = hostOf(host);
  const p = bare ? profiles.find((x) => hostOf(x.host) === bare) : undefined;
  return p ? consoleAccents(profiles)[p.id] : null;
}

/**
 * Prefix a notification title with the console it concerns —
 * "Living-room PS5: Backed up CUSA34882" — but only when the roster has
 * more than one console (single-PS5 users don't need telling which).
 *
 * For two consoles mid-work, an unprefixed "PS5 reboot requested" or
 * "Backed up …" toast is unanswerable; this is the one-line fix every
 * notification call site applies on its way into pushNotification (and
 * therefore into the OS notification mirror, which reuses the title).
 * Non-reactive by design: notifications are fire-and-forget strings
 * minted at event time, so a snapshot read is correct.
 */
export function withConsolePrefix(
  host: string | null | undefined,
  title: string,
): string {
  if (!host?.trim()) return title;
  const profiles = useRosterStore.getState().profiles;
  if (profiles.length < 2) return title;
  return `${profileNameForHost(host, profiles)}: ${title}`;
}

/** Get the currently-active profile, or null when none exists. */
export function useActiveProfile(): PS5Profile | null {
  return useRosterStore((s) => {
    if (!s.active_id) return null;
    return s.profiles.find((p) => p.id === s.active_id) ?? null;
  });
}

/** One-time migration: if the connection store has a host but the
 *  roster is empty, seed a default profile from it. Call this from
 *  AppShell's mount effect. Idempotent — safe to call on every
 *  startup. */
export function ensureRosterMigrated() {
  const { profiles, active_id, add, setActive } = useRosterStore.getState();
  if (profiles.length > 0) {
    // The roster's active profile is the single source of truth for which
    // console is selected. connection.host persists separately (its own
    // localStorage key) and can DRIFT from active_id across sessions — e.g. a
    // stale `ps5upload.host` from before the roster existed, leaving the tab
    // strip showing console A while the screens read console B's data. On
    // load, reconcile connection.host to the active profile.
    const active = profiles.find((p) => p.id === active_id) ?? profiles[0];
    if (!active) return;
    if (active.id !== active_id) {
      setActive(active.id); // also syncs connection.host + clears per-host view state
    } else if (useConnectionStore.getState().host !== active.host) {
      useConnectionStore.getState().setHost(active.host);
    }
    return;
  }
  // No roster yet: seed one from whatever single host was persisted.
  const host = useConnectionStore.getState().host?.trim();
  if (!host) return;
  const id = add({ name: `PS5 (${host})`, host });
  setActive(id);
}

// Tasks record which console they ran on by roster identity (see `Task.consoleKey`).
setConsoleKeyResolver((host) => profileIdForHost(host, useRosterStore.getState().profiles));

/**
 * Make the console at `address` the selected one, the way typing an address and committing it
 * should: a console already in the roster is selected (never two profiles on one host), otherwise
 * the active profile is re-pointed at it, and on a fresh install a profile is added.
 *
 * Never call `setHost` for this: the active roster profile is the source of truth, and
 * `ensureRosterMigrated()` reconciles `connection.host` back to it on the next mount, so a bare
 * `setHost` snapped straight back (#276). Changing the selected console remounts its screens, so
 * callers do this on commit (blur, Enter, Check), never per keystroke.
 */
export function selectConsoleByAddress(address: string): void {
  const value = cleanConsoleAddress(address);
  if (!value) return;
  const roster = useRosterStore.getState();
  const existing = roster.profiles.find((p) => hostOf(p.host) === hostOf(value));
  if (existing) {
    if (existing.id !== roster.active_id) roster.setActive(existing.id);
  } else if (roster.active_id) {
    roster.updateHost(roster.active_id, value);
  } else {
    roster.setActive(roster.add({ name: `PS5 (${value})`, host: value }));
  }
}

/** Whether this address could be another console rather than the active one at a new address, so
 *  the person has to say which: it is not in the roster, and the active profile has been seen
 *  answering. A profile that never answered has no keys to lose, so a typo is simply corrected. */
export function addressChoiceNeeded(address: string): boolean {
  const value = cleanConsoleAddress(address);
  if (!value) return false;
  const roster = useRosterStore.getState();
  if (roster.profiles.some((p) => hostOf(p.host) === value)) return false;
  return !!roster.profiles.find((p) => p.id === roster.active_id)?.last_seen_at;
}

/** Adds the console at `address` to the roster and selects it; the active one stays as it is. */
export function addConsoleByAddress(address: string): void {
  const value = cleanConsoleAddress(address);
  if (!value) return;
  const roster = useRosterStore.getState();
  roster.setActive(roster.add({ name: `PS5 (${value})`, host: value }));
}

/** The engine keeps what it last read from each console for the game page: a console removed
 *  from the roster, or now at another IP, is forgotten there too. */
function rosterHosts(profiles: PS5Profile[]): string[] {
  return [...new Set(profiles.map((p) => hostOf(p.host)).filter(Boolean))].sort();
}
useRosterStore.subscribe((s, prev) => {
  if (s.profiles === prev.profiles) return;
  // Only what left this roster: several clients can share one engine, and what this one lacks
  // may be another's console.
  const now = new Set(rosterHosts(s.profiles));
  const gone = rosterHosts(prev.profiles).filter((h) => !now.has(h));
  if (gone.length > 0) void gamesApi.forget(gone).catch(() => {});
});
