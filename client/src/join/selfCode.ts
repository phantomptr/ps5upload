// "Play from another device" (engine join_self.rs, hub PROTOCOL.md "Self codes"): the host's own
// device finds their engine by a short code, and plays as them.
//
// The code is 10 characters of Crockford base32 (50 bits), shown `K7QXM-2PA9F`. Only its first 3
// characters go into the lookup id the hub keeps (`lid`); the rest only ever opens the blob the
// engine left there, with a key made from the whole code by a slow PBKDF2. So the hub sees a
// lookup id and ciphertext, never what opens the door: the blob names the engine's hub room, its
// certificate fingerprint (the page checks the answer against it, as an invite link's `fp`) and a
// one-time key the engine takes once.
//
// A remembered device keeps a random secret here; the engine keeps only its SHA-256 (K). Each
// connection proves it with HMAC(K, fp) over the engine certificate this page saw, and the engine
// answers HMAC(K, fp) of its own: a hub in the middle (another certificate) gets neither.

import { b64url, fromB64url } from "../lib/room/knock";

/** The code's characters (Crockford base32: no I, L, O, U). */
export const SELF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const SELF_CODE_LEN = 10;
/** PBKDF2 rounds: about a second in a car's browser, and costly to guess from the hub's side. */
export const SELF_KDF_ROUNDS = 300_000;
/** The blob's plaintext, padded with spaces to this many bytes. */
export const SELF_PLAIN_LEN = 320;
/** The blob as the hub keeps it: base64url of nonce + ciphertext + tag. */
export const SELF_BLOB_LEN = 464;
const DOMAIN = "ps5upload-self-code/1:";
const DEV = "ps5upload-self-dev/1:";

/** A code as typed → its 10 characters; null when it can't be one. Case, spaces and dashes don't
 *  matter, and O / I / L read as 0 / 1 / 1. */
export function normalizeSelfCode(text: string): string | null {
  const c = text
    .toUpperCase()
    .replace(/[\s\-_.]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (c.length !== SELF_CODE_LEN) return null;
  for (const ch of c) if (!SELF_ALPHABET.includes(ch)) return null;
  return c;
}

/** What a typed code shows as in the field: its valid characters, upper case, a dash after the
 *  fifth (at most 10). */
export function typedSelfCode(text: string): string {
  const chars = text
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .split("")
    .filter((ch) => SELF_ALPHABET.includes(ch))
    .slice(0, SELF_CODE_LEN)
    .join("");
  return chars.length > 5 ? `${chars.slice(0, 5)}-${chars.slice(5)}` : chars;
}

/** `K7QXM2PA9F` → `K7QXM-2PA9F`. */
export function displaySelfCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

const enc = (s: string) => new TextEncoder().encode(s);

function subtleOf(c: Crypto | undefined = globalThis.crypto): SubtleCrypto {
  if (!c?.subtle) throw new Error("no_crypto");
  return c.subtle;
}

/** What a page without WebCrypto uses instead (selfSoftCrypto.ts): the app's web UI over http. */
export interface SelfCrypto {
  sha256(b: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
  hmac(key: Uint8Array<ArrayBuffer>, msg: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
  pbkdf2(pw: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, rounds: number): Promise<Uint8Array<ArrayBuffer>>;
  /** AES-256-GCM; rejects when it does not open. */
  open(key: Uint8Array<ArrayBuffer>, nonce: Uint8Array<ArrayBuffer>, aad: Uint8Array<ArrayBuffer>, sealed: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
}
let soft: SelfCrypto | null = null;
/** Use `c` where this page has no WebCrypto (null: nothing). */
export function setSoftCrypto(c: SelfCrypto | null): void {
  soft = c;
}
/** Codes can be checked on this page. */
export const canCheckCodes = (): boolean => !!globalThis.crypto?.subtle || !!soft;
const softNow = (): SelfCrypto | null => (globalThis.crypto?.subtle ? null : soft);

/** The lookup id for the hub: made from the code's first 3 characters only. */
export async function selfLookupId(code: string): Promise<string> {
  const text = enc(`${DOMAIN}lookup:${code.slice(0, 3)}`);
  const s = softNow();
  const d = s ? await s.sha256(text) : await subtleOf().digest("SHA-256", text);
  return b64url(new Uint8Array(d)).slice(0, 16);
}

/** A blob's key: WebCrypto's own, or the bytes for the one without. */
export type SelfKey = CryptoKey | Uint8Array<ArrayBuffer>;

/** The blob's AES-256-GCM key, from the whole code (slow on purpose). */
export async function selfBlobKey(
  code: string,
  lid: string,
  rounds: number = SELF_KDF_ROUNDS,
): Promise<SelfKey> {
  const js = softNow();
  if (js) return js.pbkdf2(enc(code), enc(DOMAIN + lid), rounds);
  const s = subtleOf();
  const base = await s.importKey("raw", enc(code), "PBKDF2", false, [
    "deriveKey",
  ]);
  return s.deriveKey(
    {
      name: "PBKDF2",
      salt: enc(DOMAIN + lid),
      iterations: rounds,
      hash: "SHA-256",
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** What a blob holds: the engine's hub room, its certificate, the one-time key, the host's name
 *  and hub. */
export interface SelfTicket {
  room: string;
  fp: string;
  key: string;
  host: string;
  hub: string | null;
}

/** Opens one blob with `key`; null when it is not this code's (or not a blob at all). */
export async function openSelfBlob(
  key: SelfKey,
  lid: string,
  blob: string,
): Promise<SelfTicket | null> {
  if (blob.length !== SELF_BLOB_LEN || !/^[A-Za-z0-9_-]+$/.test(blob))
    return null;
  try {
    const b = fromB64url(blob);
    if (!b) return null;
    const plain =
      key instanceof Uint8Array
        ? await softNow()!.open(key, b.slice(0, 12), enc(DOMAIN + lid), b.slice(12))
        : await subtleOf().decrypt({ name: "AES-GCM", iv: b.slice(0, 12), additionalData: enc(DOMAIN + lid) }, key, b.slice(12));
    const v = JSON.parse(new TextDecoder().decode(plain).trimEnd()) as Record<
      string,
      unknown
    >;
    const str = (x: unknown) => (typeof x === "string" ? x : "");
    if (
      v.v !== 1 ||
      !/^[A-Za-z0-9_-]{22}$/.test(str(v.r)) ||
      !/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/.test(str(v.f)) ||
      !str(v.k)
    )
      return null;
    const hub = str(v.h);
    return {
      room: str(v.r),
      fp: str(v.f),
      key: str(v.k).slice(0, 64),
      host: str(v.n).trim().slice(0, 64),
      hub: /^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:]+\](:\d{1,5})?$/.test(
        hub,
      )
        ? hub
        : null,
    };
  } catch {
    return null;
  }
}

/** The blob as the engine makes it (the tests' side, the same steps as join_self.rs). */
export async function sealSelfBlob(
  key: SelfKey,
  lid: string,
  plainJson: string,
  nonce: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const p = enc(plainJson.padEnd(SELF_PLAIN_LEN, " "));
  if (p.length !== SELF_PLAIN_LEN) throw new Error("too_long");
  const c = new Uint8Array(
    await subtleOf().encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: enc(DOMAIN + lid) },
      key as CryptoKey,
      p,
    ),
  );
  const out = new Uint8Array(12 + c.length);
  out.set(nonce, 0);
  out.set(c, 12);
  return b64url(out);
}

/** A remembered device's secret: 32 random bytes. */
export function newDeviceSecret(c: Crypto = globalThis.crypto): string {
  return b64url(c.getRandomValues(new Uint8Array(32)));
}

async function hmac(secret: string, msg: string): Promise<string> {
  const js = softNow();
  if (js) return b64url(await js.hmac(await js.sha256(enc(secret)), enc(msg)));
  const s = subtleOf();
  const k = await s.digest("SHA-256", enc(secret));
  const key = await s.importKey(
    "raw",
    k,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return b64url(new Uint8Array(await s.sign("HMAC", key, enc(msg))));
}

/** This device's proof for the engine whose certificate is `fp` (as this page saw it). */
export const deviceProof = (secret: string, fp: string) =>
  hmac(secret, `${DEV}device:${fp.toUpperCase()}`);
/** What the real engine answers for `fp`. */
export const hostProof = (secret: string, fp: string) =>
  hmac(secret, `${DEV}host:${fp.toUpperCase()}`);

// ── This device, remembered ──────────────────────────────────────────────────────────────────

export const SELF_KEY = "ps5upload.self.v1";

/** A device the host's engine remembers: where to find it, and the secret it proves itself with.
 *  Kept in this browser only (never in an address). */
/** A PS5 paired at home: an id of the engine's own (says nothing of its address) and its name. */
export interface SelfConsole {
  id: string;
  name: string;
  /** The one played last. */
  now: boolean;
}

export interface SelfDevice {
  room: string;
  hub: string;
  device: string;
  secret: string;
  host: string;
  saved: number;
  /** The PS5s it can play (13.1.36; none kept by 13.1.35: the last one is played). */
  consoles?: SelfConsole[];
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const local = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export function loadSelfDevice(
  store: Store | null = local(),
): SelfDevice | null {
  try {
    const v = JSON.parse(
      store?.getItem(SELF_KEY) ?? "null",
    ) as Partial<SelfDevice> & { v?: number };
    if (!v || v.v !== 1) return null;
    const ok = (x: unknown, re: RegExp) => typeof x === "string" && re.test(x);
    if (
      !ok(v.room, /^[A-Za-z0-9_-]{22}$/) ||
      !ok(v.device, /^[A-Za-z0-9_-]{8,64}$/) ||
      !ok(v.secret, /^[A-Za-z0-9_-]{43}$/) ||
      !ok(v.hub, /^[A-Za-z0-9.:[\]-]{1,255}$/)
    )
      return null;
    return {
      room: v.room!,
      hub: v.hub!,
      device: v.device!,
      secret: v.secret!,
      host: typeof v.host === "string" ? v.host.slice(0, 64) : "",
      saved: typeof v.saved === "number" ? v.saved : 0,
      ...(Array.isArray(v.consoles)
        ? {
            consoles: v.consoles
              .filter((c) => !!c && ok(c.id, /^[A-Za-z0-9_-]{8,32}$/) && typeof c.name === "string")
              .slice(0, 16)
              .map((c) => ({ id: c.id, name: c.name.slice(0, 64), now: c.now === true })),
          }
        : {}),
    };
  } catch {
    return null;
  }
}

export function saveSelfDevice(
  d: SelfDevice,
  store: Store | null = local(),
): boolean {
  try {
    store?.setItem(SELF_KEY, JSON.stringify({ v: 1, ...d }));
    return !!store;
  } catch {
    return false;
  }
}

export function forgetSelfDevice(store: Store | null = local()): void {
  try {
    store?.removeItem(SELF_KEY);
  } catch {
    // Nothing kept.
  }
}

/** What this device is called at home, when the person named it here. */
export const SELF_NAME_KEY = "ps5upload.self.name";

export function savedDeviceName(store: Store | null = local()): string | null {
  try {
    return store?.getItem(SELF_NAME_KEY)?.trim().slice(0, 32) || null;
  } catch {
    return null;
  }
}

export function saveDeviceName(name: string, store: Store | null = local()): void {
  try {
    const n = name.trim().slice(0, 32);
    if (n) store?.setItem(SELF_NAME_KEY, n);
    else store?.removeItem(SELF_NAME_KEY);
  } catch {
    // Private mode: the device's own kind is its name.
  }
}

/** The PS5 a remembered device plays when nothing else is chosen, by name ("" when only 13.1.35
 *  knew it). */
export function lastConsole(d: SelfDevice): SelfConsole | null {
  return d.consoles?.find((c) => c.now) ?? d.consoles?.[0] ?? null;
}

/** What to call this device in a sentence. */
export function deviceWord(
  ua: string = typeof navigator === "undefined" ? "" : navigator.userAgent || "",
  touchPoints: number = typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints || 0,
): "car" | "phone" | "computer" | "device" {
  if (/\bTesla\b/i.test(ua)) return "car";
  if (/\b(TV|SmartTV|Tizen|Web0S|webOS|BRAVIA|AFT\w)\b/i.test(ua)) return "device";
  if (/iPhone/.test(ua) || (/Android/.test(ua) && /Mobile/.test(ua))) return "phone";
  // (An iPad's Safari says Macintosh; only it has a touch screen.)
  if (/iPad|Android/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return "device";
  if (/Macintosh|Windows|CrOS|Linux/.test(ua)) return "computer";
  return "device";
}

/** The name the host's list shows for this device: the one given here, else its kind. */
export function selfDeviceName(
  ua?: string,
): string {
  return (ua === undefined ? savedDeviceName() : null) ?? deviceKindName(ua);
}

function deviceKindName(
  ua: string = typeof navigator === "undefined"
    ? ""
    : navigator.userAgent || "",
): string {
  if (/\bTesla\b/i.test(ua)) return "Tesla";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua))
    return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  if (/CrOS/.test(ua)) return "Chromebook";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Linux/.test(ua)) return "Linux PC";
  return "Browser";
}
