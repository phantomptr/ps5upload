// What the "Name on the PS5" field does (PackageNameCard), apart from how it looks: read a
// picked package's name, hold what the user types, and change the name in the package.

import type { PkgNames, PkgRenamed } from "../../api/pkgName";

export interface NameFlowState {
  /** The package the state is about; null before one is picked. */
  path: string | null;
  loading: boolean;
  /** The names as the package holds them now; null until read (or when it could not be). */
  names: PkgNames | null;
  /** What the field holds. */
  value: string;
  allLanguages: boolean;
  /** One name for the package, or each language its own (#1024). */
  mode: "one" | "each";
  /** In `each`: what each language's field holds, by its key. */
  each: Record<string, string>;
  saving: boolean;
  /** The last change made to this package. */
  saved: PkgRenamed | null;
  /** Why the name could not be read (`read`) or changed (`save`), in the engine's words. */
  error: { during: "read" | "save"; reason: string } | null;
}

export interface NameFlowDeps {
  read: (path: string) => Promise<PkgNames>;
  set: (path: string, name: string, allLanguages: boolean) => Promise<PkgRenamed>;
  /** Each language in `names` its own name. */
  setEach?: (path: string, names: Record<string, string>) => Promise<PkgRenamed>;
  /** The package was changed: whoever shows its details reads them again. */
  renamed?: (path: string) => void;
}

const EMPTY: NameFlowState = {
  path: null,
  loading: false,
  names: null,
  value: "",
  allLanguages: false,
  mode: "one",
  each: {},
  saving: false,
  saved: null,
  error: null,
};

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** The room the package has for the name in the field, in UTF-8 bytes: how many fit (`limit`:
 *  the package's own room for what would change, the default name alone or every language;
 *  the engine's overall limit when it gives no room), how many the name takes, and how many
 *  are left (negative: that many too long). null with no package read, or one that refuses. */
export function nameRoom(s: NameFlowState): { limit: number; used: number; left: number } | null {
  if (!s.names || s.names.refusal) return null;
  const { room, max_bytes, other_names } = s.names;
  const every = s.allLanguages && other_names > 0;
  const limit = Math.min(max_bytes, room ? (every ? room.all_languages : room.default_name) : max_bytes);
  const used = utf8Bytes(s.value.trim());
  return { limit, used, left: limit - used };
}

// ─── One name per language (#1024) ──────────────────────────────────────────────────────

/** How many bytes `name` takes where the package keeps it, as the engine counts: a PS5
 *  package's param.json writes a `"` or a backslash with a backslash before it. */
export function storedLen(platform: PkgNames["platform"], name: string): number {
  const bytes = utf8Bytes(name);
  if (platform !== "ps5") return bytes;
  let escaped = 0;
  for (const c of name) if (c === '"' || c === "\\") escaped += 1;
  return bytes + escaped;
}

/** Whether "Per language" can be offered: a package that can be renamed, from an engine that
 *  says each language's room, for a package with more than one name. */
export function eachOffered(names: PkgNames | null): boolean {
  if (!names || names.refusal || names.entries.length < 2) return false;
  return (names.room?.languages?.length ?? 0) === names.entries.length;
}

export interface EachRoom {
  /** All names together may take this many bytes; null when each has its own room (PS4). */
  shared: number | null;
  /** What all of them take as the fields hold them. */
  used: number;
  /** `shared - used` (negative: that many too many); null with no shared room. */
  left: number | null;
  /** The fields whose name is too long on its own, with the most it may take. */
  over: { key: string; max: number }[];
}

const trimmedEach = (s: NameFlowState, key: string, held: string) => (s.each[key] ?? held).trim();

/** The room the per-language fields take, counted as the engine counts it: a name left as it
 *  is takes what it takes in the package now, a changed one what it will take. */
export function eachRoom(s: NameFlowState): EachRoom | null {
  const names = s.names;
  if (!names || !eachOffered(names)) return null;
  const room = names.room!;
  const languages = room.languages!;
  let used = 0;
  const over: EachRoom["over"] = [];
  names.entries.forEach((e, i) => {
    const lang = languages[i];
    const value = trimmedEach(s, e.key, e.name);
    if (value === e.name) {
      used += lang.used;
      return;
    }
    const cost = storedLen(names.platform, value);
    used += cost;
    const max = Math.min(lang.max, names.max_bytes);
    if (cost > max || utf8Bytes(value) > names.max_bytes) over.push({ key: e.key, max });
  });
  const shared = room.shared ?? null;
  return { shared, used, left: shared === null ? null : shared - used, over };
}

/** What a save in "Per language" sends: the languages whose field differs from the package. */
export function eachChanges(s: NameFlowState): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of s.names?.entries ?? []) {
    const value = trimmedEach(s, e.key, e.name);
    if (value !== e.name) out[e.key] = value;
  }
  return out;
}

const eachOf = (names: PkgNames | null): Record<string, string> =>
  Object.fromEntries((names?.entries ?? []).map((e) => [e.key, e.name]));

/** The language a PS4 `param.sfo` key (`TITLE_00`…`TITLE_29`) names, by the console's own
 *  numbering. */
const PS4_LANGUAGES = [
  "ja", "en-US", "fr", "es", "de", "it", "nl", "pt-PT", "ru", "ko",
  "zh-Hant", "zh-Hans", "fi", "sv", "da", "no", "pl", "pt-BR", "en-GB", "tr",
  "es-419", "ar", "fr-CA", "cs", "hu", "el", "ro", "th", "vi", "id",
];

/** A field's label: the language's name in the app's language, with the package's own key
 *  after it ("Japanese (ja-JP)"). `fallback` names a key that is no language: a PS5 name
 *  outside any language (`""`) and a PS4 package's default `TITLE`. */
export function languageLabel(key: string, uiLang: string, fallback: string): string {
  const code = /^TITLE_\d\d$/.test(key) ? PS4_LANGUAGES[Number(key.slice(6))] : key === "TITLE" ? "" : key;
  if (!code) return key ? `${fallback} (${key})` : fallback;
  let name: string | undefined;
  let base = code;
  try {
    // The language (and script: Simplified and Traditional Chinese differ), without the region,
    // which the key after it says: "Japanese (ja-JP)", not "Japanese (Japan) (ja-JP)".
    const locale = new Intl.Locale(code);
    base = locale.script ? `${locale.language}-${locale.script}` : locale.language;
    name = new Intl.DisplayNames([uiLang, "en"], { type: "language" }).of(base);
  } catch {
    name = undefined;
  }
  return name && name !== base ? `${name} (${key})` : key;
}

/** Why Save is not offered in "Per language": a field left empty, a name too long on its own or
 *  names that together do not fit (both said under the fields, before anything is sent), or no
 *  field changed. */
function eachBlocked(s: NameFlowState): "empty" | "same" | "too_long" | null {
  const changes = eachChanges(s);
  const keys = Object.keys(changes);
  if (keys.some((k) => changes[k] === "")) return "empty";
  const room = eachRoom(s);
  if (room && (room.over.length > 0 || (room.left ?? 0) < 0)) return "too_long";
  if (keys.length === 0) return "same";
  return null;
}

/** Why Change name is not offered for what the field holds: nothing typed, nothing to change
 *  (the same name, unless every language is asked for and some differ), a name longer than the
 *  package has room for (counted in bytes, as the engine counts: said in the field itself,
 *  before anything is sent), the package refuses a rename, or it is being read or written.
 *  null when it can be pressed. */
export function saveBlocked(
  s: NameFlowState,
): "empty" | "same" | "too_long" | "refused" | "busy" | null {
  if (!s.names || s.loading || s.saving) return "busy";
  if (s.names.refusal) return "refused";
  if (s.mode === "each") return eachOffered(s.names) ? eachBlocked(s) : "busy";
  const name = s.value.trim();
  if (!name) return "empty";
  const changesOthers = s.allLanguages && s.names.other_names > 0;
  if (name === s.names.name && !changesOthers) return "same";
  if ((nameRoom(s)?.left ?? 0) < 0) return "too_long";
  return null;
}

export interface NameFlow {
  get: () => NameFlowState;
  subscribe: (listener: () => void) => () => void;
  /** Read `path`'s name (null: no package). An answer for a package picked before is dropped. */
  load: (path: string | null) => Promise<void>;
  setValue: (value: string) => void;
  setAllLanguages: (all: boolean) => void;
  /** One name, or each language its own. */
  setMode: (mode: NameFlowState["mode"]) => void;
  /** What the field of the language `key` holds. */
  setEachValue: (key: string, value: string) => void;
  /** Change the package's name to what the field holds (or each language's, in `each`). */
  save: () => Promise<void>;
}

export function createNameFlow(deps: NameFlowDeps): NameFlow {
  let state = EMPTY;
  const listeners = new Set<() => void>();
  const put = (next: Partial<NameFlowState>) => {
    state = { ...state, ...next };
    for (const l of listeners) l();
  };
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async load(path) {
      if (!path) {
        put(EMPTY);
        return;
      }
      put({ ...EMPTY, path, loading: true });
      try {
        const names = await deps.read(path);
        if (state.path !== path) return;
        put({ loading: false, names, value: names.name, each: eachOf(names) });
      } catch (e) {
        if (state.path !== path) return;
        put({ loading: false, error: { during: "read", reason: reasonOf(e) } });
      }
    },
    setValue(value) {
      put({ value, saved: null, error: state.error?.during === "save" ? null : state.error });
    },
    setAllLanguages(allLanguages) {
      put({ allLanguages, saved: null });
    },
    setMode(mode) {
      if (mode === state.mode) return;
      put({ mode, saved: null, error: state.error?.during === "save" ? null : state.error });
    },
    setEachValue(key, value) {
      put({
        each: { ...state.each, [key]: value },
        saved: null,
        error: state.error?.during === "save" ? null : state.error,
      });
    },
    async save() {
      const path = state.path;
      if (!path || saveBlocked(state)) return;
      const each = state.mode === "each";
      if (each && !deps.setEach) return;
      const name = state.value.trim();
      const changes = eachChanges(state);
      put({ saving: true, error: null, saved: null });
      try {
        const saved = each
          ? await deps.setEach!(path, changes)
          : await deps.set(path, name, state.allLanguages);
        if (state.path !== path) return;
        // The package as it is now, read again: the names it holds are the ones to show.
        let names = state.names;
        try {
          names = await deps.read(path);
        } catch {
          // The change is made; an unread name only leaves the field showing what was typed.
        }
        if (state.path !== path) return;
        put({
          saving: false,
          saved,
          names,
          value: names?.name ?? saved.name,
          allLanguages: false,
          // Unread, the fields keep what was typed, as the one-name field does.
          each: names !== state.names ? eachOf(names) : state.each,
        });
        deps.renamed?.(path);
      } catch (e) {
        if (state.path !== path) return;
        put({ saving: false, error: { during: "save", reason: reasonOf(e) } });
      }
    },
  };
}
