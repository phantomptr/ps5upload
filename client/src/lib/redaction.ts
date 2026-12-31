/**
 * Redaction for bug reports (spec §3.4). One `Redactor` per report, so an address gets the same
 * placeholder (`<ip-1>`, `<ip-2>`) in every file and ".100 vs .99" stays readable. Secrets are
 * removed whatever the switch says; the rest only when `redact` is on. The desktop builder
 * (client/src-tauri/src/commands/bug_report.rs) implements the same rules, and both are tested
 * against redaction.vectors.json.
 */
export interface Redactor {
  text(s: string): string;
}

const SECRET_NAMES = new Set(["key", "pass", "pwd", "auth", "sig", "streamid", "invite", "pin", "morning", "psk"]);
const SECRET_ENDS = [
  "_key",
  "-key",
  "apikey",
  "token",
  "password",
  "passwd",
  "passcode",
  "secret",
  "credential",
  "signature",
  "authorization",
  "account_id",
  "_pin",
];

/** This name holds a secret (`stream_key`, `X-Api-Key`, `access_token`, `password`, `invite`…).
 *  The engine's rule, name for name (ps5upload-core secret_text.rs `is_secret_name`), and the
 *  desktop builder's (redact_json.rs): a list of our own fields missed `api_key`, `invite` and
 *  whatever a library's error quotes. */
export function isSecretName(name: string): boolean {
  const n = name.toLowerCase();
  return SECRET_NAMES.has(n) || SECRET_ENDS.some((end) => n.endsWith(end));
}

// `"name": "` up to where the value starts, for any name (letters, digits, `_`, `-`). The value's
// end is found by reading it (below), not by the pattern: "everything up to the next quote"
// stopped at a quote the value escapes (`\"`) and left the rest of a secret in the report. The
// desktop builder reads values the same way (client/src-tauri/src/commands/redact_json.rs).
const WS = "[ \\t\\n\\f\\r]*";
const NAME = "[A-Za-z0-9_-]+";
const JSON_OPEN = new RegExp(`"(${NAME})"${WS}:${WS}"`, "g");
// The same, inside JSON stored as a string (localStorage values): `\"key\":\"value\"`.
const JSON_ESCAPED_OPEN = new RegExp(`\\\\"(${NAME})\\\\"${WS}:${WS}\\\\"`, "g");
const isSerialName = (name: string) => name.toLowerCase() === "serial";

/** Where a JSON string value that starts at `from` ends: its first quote that no backslash
 *  escapes (`\"` stays inside, `\\"` ends it). A value cut short ends at the line's end. */
function plainValueEnd(s: string, from: number): number {
  let i = from;
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "\n") return i;
    i += c === "\\" ? 2 : 1;
  }
  return s.length;
}

/** The same for a value inside JSON that is itself stored in a JSON string, where the inner
 *  text's `"` reads `\"` and its `\` reads `\\`: the value ends at the first `\"` the inner text
 *  does not escape (`\\\"` stays inside, `\\\\\"` ends it). A bare `"` ends the outer string, and
 *  so the value. */
function escapedValueEnd(s: string, from: number): number {
  let i = from;
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "\n") return i;
    if (c !== "\\") {
      i += 1;
      continue;
    }
    const next = s[i + 1];
    // The inner text's closing quote.
    if (next === '"') return i;
    if (next !== "\\") {
      // An escape of the outer string (`\n`, `é`).
      i += 2;
      continue;
    }
    // One backslash of the inner text: it escapes what follows there.
    const a = s[i + 2];
    const b = s[i + 3];
    if (a === undefined) return s.length;
    if (a === "\\" && (b === "\\" || b === '"')) i += 4;
    else if (a === '"' || a === "\n") return i + 2;
    else i += 3;
  }
  return s.length;
}

/** Every value that follows a match of `open` whose name `keys` accepts becomes `to`. */
function replaceJsonValues(
  s: string,
  open: RegExp,
  keys: (name: string) => boolean,
  to: string,
  valueEnd: (s: string, from: number) => number,
): string {
  open.lastIndex = 0;
  let out = "";
  let cursor = 0;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    if (!keys(m[1])) {
      // Not this field: the next one may start at this one's value (`"a":"token":"x"`).
      open.lastIndex = m.index + 1;
      continue;
    }
    const start = m.index + m[0].length;
    const end = Math.min(valueEnd(s, start), s.length);
    out += s.slice(cursor, start) + to;
    cursor = end;
    open.lastIndex = Math.max(end, m.index + 1);
  }
  return out + s.slice(cursor);
}

const code = (ch: string) => ch.charCodeAt(0);
const isDigit = (c: number) => c >= code("0") && c <= code("9");
const isAlpha = (c: number) => (c >= code("A") && c <= code("Z")) || (c >= code("a") && c <= code("z"));
const isHex = (c: number) => isDigit(c) || (c >= code("A") && c <= code("F")) || (c >= code("a") && c <= code("f"));
const isWord = (c: number) => isDigit(c) || isAlpha(c) || c === code("_");
const isNameChar = (c: number) => isWord(c) || c === code("-");
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/** The next `=`, or `: ` with a quote after it. */
function nextMark(s: string, from: number): number {
  for (let i = from; i < s.length; i += 1) {
    if (s[i] === "=" || (s[i] === ":" && s[i + 1] === " " && s[i + 2] === '"')) return i;
  }
  return -1;
}

/** The inside of a quoted value opening at `from` (`"a b"`, `'a'`, or `\\"a\\"` in stored JSON), or
 *  null. A quote followed by JSON's own punctuation closes the text the name stood in
 *  (`{"q":"token="}`): it opens nothing. */
function quotedValue(s: string, from: number): [number, number] | null {
  const escaped = s[from] === "\\";
  const at = escaped ? from + 1 : from;
  const q = s[at];
  if (q !== '"' && q !== "'") return null;
  const start = at + 1;
  if (start >= s.length || ",}]:\\\"'".includes(s[start]) || isSpace(s.charCodeAt(start))) return null;
  let i = start;
  while (i < s.length && s[i] !== "\n") {
    if (s[i] === "\\") {
      if (escaped && s[i + 1] === q) break;
      i += 2;
      continue;
    }
    if (s[i] === q) break;
    i += 1;
  }
  return [start, Math.min(i, s.length)];
}

/** `name=value` with a secret name (`token=…`, `?invite=…&api_key=…`): the value, up to
 *  whitespace, `&` or `"`, or the inside of its quotes, becomes `to`. Also a struct as Rust prints
 *  it: `token: "…"`. */
function replaceKvValues(s: string, to: string): string {
  let out = "";
  let cursor = 0;
  let i = nextMark(s, 0);
  while (i !== -1) {
    let start = i;
    while (start > cursor && isNameChar(s.charCodeAt(start - 1))) start -= 1;
    const colon = s[i] === ":";
    const quoted = quotedValue(s, colon ? i + 2 : i + 1);
    if (quoted || colon) {
      if (quoted && isSecretName(s.slice(start, i))) {
        out += s.slice(cursor, quoted[0]) + to;
        cursor = quoted[1];
        i = nextMark(s, cursor);
      } else {
        i = nextMark(s, i + 1);
      }
      continue;
    }
    const vstart = i + 1;
    let vend = vstart;
    while (vend < s.length) {
      const c = s.charCodeAt(vend);
      if (isSpace(c) || c === code("&") || c === code('"')) break;
      vend += 1;
    }
    if (vend > vstart && isSecretName(s.slice(start, i))) {
      out += s.slice(cursor, vstart) + to;
      cursor = vend;
      i = nextMark(s, vend);
    } else {
      i = nextMark(s, i + 1);
    }
  }
  return out + s.slice(cursor);
}

/** `scheme://user:password@host`: what stands before the `@` becomes `to`. The address part of
 *  a URL ends at `/`, `?`, `#`, whitespace, a quote, `<`, `>` or a backtick. */
function replaceUrlUserinfo(s: string, to: string): string {
  let out = "";
  let cursor = 0;
  let from = 0;
  for (let at = s.indexOf("://", from); at !== -1; at = s.indexOf("://", from)) {
    const start = at + 3;
    let end = start;
    let sign = -1;
    while (end < s.length && !isSpace(s.charCodeAt(end)) && !"/?#\"'<>`".includes(s[end])) {
      if (s[end] === "@") sign = end;
      end += 1;
    }
    if (sign > start) {
      out += s.slice(cursor, start) + to;
      cursor = sign;
    }
    from = end;
  }
  return out + s.slice(cursor);
}

/** An IPv6 address as text: eight groups of one to four hex digits, or fewer around one `::`. */
function isIpv6(c: string): boolean {
  const groups = (side: string): number => {
    if (side === "") return 0;
    const g = side.split(":");
    return g.every((x) => /^[0-9a-fA-F]{1,4}$/.test(x)) ? g.length : -1;
  };
  const at = c.indexOf("::");
  if (at === -1) return groups(c) === 8;
  const right = c.slice(at + 2);
  if (right.includes("::")) return false;
  const l = groups(c.slice(0, at));
  const r = groups(right);
  return l >= 0 && r >= 0 && l + r >= 1 && l + r <= 7;
}

/** An IPv6 address with no brackets around it (`fe80::1c2:3ff`, `2001:db8::1`), not inside a
 *  longer word, becomes what `name` gives for it. One colon before or after the address is the
 *  text's own (`addr:fe80::1`, `fe80::1: refused`); clock times and MAC addresses have too few
 *  groups to be one. */
function replaceBareIpv6(s: string, name: (addr: string) => string): string {
  const inRun = (c: number) => isHex(c) || c === code(":");
  let out = "";
  let cursor = 0;
  let i = 0;
  while (i < s.length) {
    if (!inRun(s.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let start = i;
    while (i < s.length && inRun(s.charCodeAt(i))) i += 1;
    let end = i;
    if (end - start >= 2 && s[start] === ":" && s[start + 1] !== ":") start += 1;
    if (end - start >= 2 && s[end - 1] === ":" && s[end - 2] !== ":") end -= 1;
    // Not the start of a dotted IPv4 tail (`::ffff:192.0.2.1`): that part is an IPv4 address.
    const bounded =
      (start === 0 || !isWord(s.charCodeAt(start - 1))) &&
      (end === s.length ||
        !(isWord(s.charCodeAt(end)) || (s[end] === "." && end + 1 < s.length && isDigit(s.charCodeAt(end + 1)))));
    if (bounded && isIpv6(s.slice(start, end))) {
      out += s.slice(cursor, start) + name(s.slice(start, end));
      cursor = end;
    }
  }
  return out + s.slice(cursor);
}

// A pairing PIN after the word PIN, in any spelling a log has used: "Remote Play PIN: 14928144",
// "pin":"14928144", "pin": 14928144. Helpers before 11.5 wrote it to stderr.log.
const PIN = /(^|[^A-Za-z0-9_])(pin)([:="\\ \t]{1,8})(\d{4,})/gi;
const HOME_POSIX = /\/(?:Users|home)\/[^/\s"\\]+/g;
// The separator is one backslash, or the same run of them on both sides of `Users` when the path
// is JSON-escaped (`C:\\Users\\bob` in report.json, `C:\\\\Users\\\\bob` in a stored JSON string).
// A Windows name may hold spaces ("John Smith"): it then runs to the next separator, when one
// follows within what a folder name can be; a name with nothing after it ends at a space, as
// before. `Users` in any case (some tools print the path in lower case).
const HOME_WIN = /[A-Za-z]:(\\+)Users\1(?:[^\\/:*?"<>|\r\n]{1,40}(?=\\)|[^\\\s"]+)/gi;
const MAC = /\b[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}\b/g;
const IPV6_BRACKETED = /\[([0-9a-fA-F]*:[0-9a-fA-F:]*)\]/g;
// An address is four 1-3 digit parts not inside a longer dotted number ("1.2.3.4.5", "6.5.2.1.0"):
// it may follow a word and a dot ("Draft.192.168.0.5") or end before one ("…100.json").
const IPV4 = /(^|[^0-9.]|[A-Za-z_-]\.)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?=$|[^0-9.]|\.(?![0-9]))/g;

export function createRedactor(opts: { redact: boolean }): Redactor {
  const ips = new Map<string, number>();
  const ip = (addr: string) => {
    let n = ips.get(addr);
    if (n === undefined) {
      n = ips.size + 1;
      ips.set(addr, n);
    }
    return `<ip-${n}>`;
  };
  return {
    text(s: string): string {
      let out = s.replace(PIN, "$1$2$3<removed>");
      out = replaceUrlUserinfo(out, "<removed>");
      out = replaceJsonValues(out, JSON_OPEN, isSecretName, "<removed>", plainValueEnd);
      out = replaceJsonValues(out, JSON_ESCAPED_OPEN, isSecretName, "<removed>", escapedValueEnd);
      out = replaceKvValues(out, "<removed>");
      if (!opts.redact) return out;
      out = replaceJsonValues(out, JSON_OPEN, isSerialName, "<serial>", plainValueEnd)
        .replace(HOME_WIN, "~")
        .replace(HOME_POSIX, "~")
        .replace(MAC, "<mac>")
        .replace(IPV6_BRACKETED, (_m, a: string) => `[${ip(a)}]`);
      out = replaceBareIpv6(out, ip);
      return out.replace(IPV4, (_m, pre: string, a: string) => `${pre}${ip(a)}`);
    },
  };
}

const secretsOnly = createRedactor({ redact: false });

/** Secrets out of a log line where it is written (state/logs.ts): keys, tokens, passwords, pairing
 *  PINs. Addresses stay; a report numbers them when it is made. */
export function scrubSecrets(s: string): string {
  return withoutLinkKeys(secretsOnly.text(s));
}

/** Links in a log line lose what comes after `?` or `#`: on a signed or premium link that is its
 *  key, whatever it is named. The engine's own addresses keep theirs. So does the token of a
 *  package the engine serves go (`/pkg-host/<token>/`). */
function withoutLinkKeys(s: string): string {
  if (!s.includes("://") && !s.includes("/pkg-host/")) return s;
  return s
    .replace(
      /\b(https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])[:/?])[^\s"'`<>?#\\]+[?#])[^\s"'`<>\\]*[^\s"'`<>\\),;:.\]]/gi,
      "$1<removed>",
    )
    .replace(/(\/pkg-host\/(?:(?:link|icon)\/)?)[^\s"'`<>\\/?),:]+/g, "$1<removed>");
}
