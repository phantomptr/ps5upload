//! Replacing the value of a named key in JSON text, for report redaction (bug_report.rs).
//!
//! Works on text, not parsed JSON: a log is a mix of JSON lines, half lines and plain words. Each
//! `"key"` is found where it stands, never by pairing quotes from the start of the text: one
//! escaped quote earlier in a line (`"a 5\" drive"`) used to shift the pairing and leave every
//! secret after it in place.
//!
//! No dependencies, so this file can be compiled and tested by itself. The same rules are in
//! client/src/lib/redaction.ts (`replaceJsonValues`), and both run redaction.vectors.json.

/// At `at`: optional ASCII whitespace, `:`, optional whitespace. The index after them.
fn after_colon(b: &[u8], mut at: usize) -> Option<usize> {
    while at < b.len() && b[at].is_ascii_whitespace() {
        at += 1;
    }
    if at >= b.len() || b[at] != b':' {
        return None;
    }
    at += 1;
    while at < b.len() && b[at].is_ascii_whitespace() {
        at += 1;
    }
    Some(at)
}

/// This name holds a secret (`stream_key`, `X-Api-Key`, `access_token`, `password`, `invite`...).
/// The engine's rule, name for name (ps5upload-core secret_text.rs `is_secret_name`), and the
/// one in client/src/lib/redaction.ts (`isSecretName`).
pub(crate) fn is_secret_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    matches!(
        name.as_str(),
        "key" | "pass" | "pwd" | "auth" | "sig" | "streamid" | "invite" | "pin" | "morning" | "psk"
    ) || [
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
    ]
    .iter()
    .any(|end| name.ends_with(end))
}

/// `serial`, in any letter case.
pub(crate) fn is_serial_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("serial")
}

/// A byte of a name: a letter, a digit, `_` or `-`.
fn in_name(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

/// A whole name at `at` that `keys` accepts. The index after it.
fn key_at(b: &[u8], at: usize, keys: fn(&str) -> bool) -> Option<usize> {
    let mut end = at;
    while end < b.len() && in_name(b[end]) {
        end += 1;
    }
    // Name bytes are ASCII, so this is text.
    let name = std::str::from_utf8(&b[at..end]).ok()?;
    (end > at && keys(name)).then_some(end)
}

/// The inside of a quoted value opening at `from` (`"a b"`, `'a'`, or `\"a\"` in stored JSON). A
/// quote followed by JSON's own punctuation closes the text the name stood in (`{"q":"token="}`):
/// it opens nothing.
fn quoted_value(b: &[u8], from: usize) -> Option<(usize, usize)> {
    let escaped = b.get(from) == Some(&b'\\');
    let at = if escaped { from + 1 } else { from };
    let q = *b.get(at).filter(|c| matches!(c, b'"' | b'\''))?;
    let start = at + 1;
    let first = *b.get(start)?;
    if first.is_ascii_whitespace() || b",}]:\\\"'".contains(&first) {
        return None;
    }
    let mut i = start;
    while i < b.len() && b[i] != b'\n' {
        match b[i] {
            b'\\' if escaped && b.get(i + 1) == Some(&q) => break,
            b'\\' => i += 2,
            c if c == q => break,
            _ => i += 1,
        }
    }
    // Two past a backslash can be inside a character: back to its start.
    let mut end = i.min(b.len());
    while end < b.len() && (b[end] & 0xC0) == 0x80 {
        end += 1;
    }
    Some((start, end))
}

/// `name=value` with a `name` that `keys` accepts (`token=…`, `?invite=…&api_key=…`): the value,
/// up to whitespace, `&` or `"`, or the inside of its quotes, becomes `with`. Also a struct as Rust
/// prints it: `token: "…"`.
pub(crate) fn replace_kv_values(s: &str, keys: fn(&str) -> bool, with: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut cursor = 0;
    let mut i = 0;
    while i < b.len() {
        let colon = b[i] == b':' && b.get(i + 1) == Some(&b' ') && b.get(i + 2) == Some(&b'"');
        if b[i] != b'=' && !colon {
            i += 1;
            continue;
        }
        let mut start = i;
        while start > cursor && in_name(b[start - 1]) {
            start -= 1;
        }
        let quoted = quoted_value(b, if colon { i + 2 } else { i + 1 });
        if quoted.is_some() || colon {
            match quoted.filter(|_| keys(&s[start..i])) {
                Some((from, to)) => {
                    out.push_str(&s[cursor..from]);
                    out.push_str(with);
                    cursor = to;
                    i = to;
                }
                None => i += 1,
            }
            continue;
        }
        let vstart = i + 1;
        let mut vend = vstart;
        while vend < b.len() && !b[vend].is_ascii_whitespace() && b[vend] != b'&' && b[vend] != b'"'
        {
            vend += 1;
        }
        if vend > vstart && keys(&s[start..i]) {
            out.push_str(&s[cursor..vstart]);
            out.push_str(with);
            cursor = vend;
            i = vend;
        } else {
            i += 1;
        }
    }
    out.push_str(&s[cursor..]);
    out
}

/// `scheme://user:password@host`: what stands before the `@` becomes `with`. The address part
/// of a URL ends at `/`, `?`, `#`, whitespace, a quote, `<`, `>` or a backtick.
pub(crate) fn replace_url_userinfo(s: &str, with: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut cursor = 0;
    let mut from = 0;
    while let Some(rel) = s[from..].find("://") {
        let start = from + rel + 3;
        let mut end = start;
        let mut at = None;
        while end < b.len()
            && !b[end].is_ascii_whitespace()
            && !matches!(
                b[end],
                b'/' | b'?' | b'#' | b'"' | b'\'' | b'<' | b'>' | b'`'
            )
        {
            if b[end] == b'@' {
                at = Some(end);
            }
            end += 1;
        }
        if let Some(at) = at.filter(|at| *at > start) {
            out.push_str(&s[cursor..start]);
            out.push_str(with);
            cursor = at;
        }
        from = end;
    }
    out.push_str(&s[cursor..]);
    out
}

/// An IPv6 address as text: eight groups of one to four hex digits, or fewer around one `::`.
fn is_ipv6(c: &str) -> bool {
    let groups = |side: &str| -> Option<usize> {
        if side.is_empty() {
            return Some(0);
        }
        let mut n = 0;
        for g in side.split(':') {
            if g.is_empty() || g.len() > 4 || !g.bytes().all(|x| x.is_ascii_hexdigit()) {
                return None;
            }
            n += 1;
        }
        Some(n)
    };
    match c.split_once("::") {
        Some((left, right)) => {
            !right.contains("::")
                && matches!((groups(left), groups(right)), (Some(l), Some(r)) if (1..=7).contains(&(l + r)))
        }
        None => groups(c) == Some(8),
    }
}

/// An IPv6 address with no brackets around it (`fe80::1c2:3ff`, `2001:db8::1`), not inside a
/// longer word: it becomes what `name` gives for it. One colon before or after the address is
/// the text's own (`addr:fe80::1`, `fe80::1: refused`); clock times and MAC addresses have too
/// few groups to be one.
pub(crate) fn replace_bare_ipv6(s: &str, mut name: impl FnMut(&str) -> String) -> String {
    let b = s.as_bytes();
    let is_word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    let in_run = |c: u8| c.is_ascii_hexdigit() || c == b':';
    let mut out = String::with_capacity(s.len());
    let mut cursor = 0;
    let mut i = 0;
    while i < b.len() {
        if !in_run(b[i]) {
            i += 1;
            continue;
        }
        let mut start = i;
        while i < b.len() && in_run(b[i]) {
            i += 1;
        }
        let mut end = i;
        if end - start >= 2 && b[start] == b':' && b[start + 1] != b':' {
            start += 1;
        }
        if end - start >= 2 && b[end - 1] == b':' && b[end - 2] != b':' {
            end -= 1;
        }
        // Not the start of a dotted IPv4 tail (`::ffff:192.0.2.1`): that part is an IPv4 address.
        let bounded = (start == 0 || !is_word(b[start - 1]))
            && (end == b.len()
                || !(is_word(b[end])
                    || (b[end] == b'.' && b.get(end + 1).is_some_and(u8::is_ascii_digit))));
        if bounded && is_ipv6(&s[start..end]) {
            out.push_str(&s[cursor..start]);
            out.push_str(&name(&s[start..end]));
            cursor = end;
        }
    }
    out.push_str(&s[cursor..]);
    out
}

/// Where a JSON string value that starts at `from` ends: its first quote that no backslash
/// escapes (`\"` stays inside, `\\"` ends it). A value cut short ends at the line's end.
fn plain_value_end(b: &[u8], from: usize) -> usize {
    let mut i = from;
    while i < b.len() {
        match b[i] {
            b'"' | b'\n' => return i,
            b'\\' => i += 2,
            _ => i += 1,
        }
    }
    b.len()
}

/// The same for a value inside JSON that is itself stored in a JSON string, where the inner
/// text's `"` reads `\"` and its `\` reads `\\`: the value ends at the first `\"` that the inner
/// text does not escape (`\\\"` stays inside, `\\\\\"` ends it). A bare `"` ends the outer
/// string, and so the value; a value cut short ends at the line's end.
fn escaped_value_end(b: &[u8], from: usize) -> usize {
    let mut i = from;
    while i < b.len() {
        match b[i] {
            b'"' | b'\n' => return i,
            b'\\' => match b.get(i + 1) {
                // The inner text's closing quote.
                Some(b'"') => return i,
                // One backslash of the inner text: it escapes what follows there.
                Some(b'\\') => match (b.get(i + 2), b.get(i + 3)) {
                    (Some(b'\\'), Some(b'\\' | b'"')) => i += 4,
                    (Some(b'"' | b'\n'), _) => return i + 2,
                    (Some(_), _) => i += 3,
                    (None, _) => return b.len(),
                },
                // An escape of the outer string (`\n`, `é`).
                _ => i += 2,
            },
            _ => i += 1,
        }
    }
    b.len()
}

fn replace_values(
    s: &str,
    keys: fn(&str) -> bool,
    with: &str,
    quote: &[u8],
    value_end: fn(&[u8], usize) -> usize,
) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut cursor = 0;
    let mut i = 0;
    while i < b.len() {
        let value = b[i..]
            .starts_with(quote)
            .then(|| key_at(b, i + quote.len(), keys))
            .flatten()
            .filter(|end| b[*end..].starts_with(quote))
            .and_then(|end| after_colon(b, end + quote.len()))
            .filter(|at| b[*at..].starts_with(quote))
            .map(|at| at + quote.len());
        let Some(start) = value else {
            i += 1;
            continue;
        };
        // Every index here sits on an ASCII byte (a quote, a backslash, a line end) or the
        // text's end, so the slices fall on character boundaries.
        let end = value_end(b, start).min(b.len());
        out.push_str(&s[cursor..start]);
        out.push_str(with);
        cursor = end;
        i = end.max(i + 1);
    }
    out.push_str(&s[cursor..]);
    out
}

/// `"key": "value"` with a `key` that `keys` accepts: the value becomes `with`.
pub(crate) fn replace_json_values(s: &str, keys: fn(&str) -> bool, with: &str) -> String {
    replace_values(s, keys, with, b"\"", plain_value_end)
}

/// The same as [`replace_json_values`] for JSON stored inside a JSON string (localStorage
/// values): `\"key\": \"value\"`.
pub(crate) fn replace_escaped_json_values(s: &str, keys: fn(&str) -> bool, with: &str) -> String {
    replace_values(s, keys, with, b"\\\"", escaped_value_end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(s: &str) -> String {
        replace_json_values(s, is_secret_name, "<removed>")
    }

    fn escaped(s: &str) -> String {
        replace_escaped_json_values(s, is_secret_name, "<removed>")
    }

    #[test]
    fn secret_names_follow_the_engines_rule() {
        for name in [
            "key",
            "PASS",
            "invite",
            "stream_key",
            "X-Api-Key",
            "apikey",
            "access_token",
            "launchToken",
            "wifi_password",
            "client_secret",
            "wake_credential",
            "psn_account_id",
            "parental_pin",
            "Authorization",
        ] {
            assert!(is_secret_name(name), "{name}");
        }
        for name in [
            "keyboard",
            "token_count",
            "passed",
            "name",
            "pinned",
            "",
            "host",
        ] {
            assert!(!is_secret_name(name), "{name}");
        }
    }

    #[test]
    fn a_json_field_with_a_secret_name_loses_its_value() {
        assert_eq!(
            plain(r#"{"api_key":"A","X-Api-Key":"B","invite":"C","keyboard":"us"}"#),
            r#"{"api_key":"<removed>","X-Api-Key":"<removed>","invite":"<removed>","keyboard":"us"}"#
        );
        assert_eq!(
            escaped(r#"{\"session_token\":\"A\",\"host\":\"b\"}"#),
            r#"{\"session_token\":\"<removed>\",\"host\":\"b\"}"#
        );
    }

    #[test]
    fn query_and_name_value_secrets_lose_their_value() {
        let kv = |s: &str| replace_kv_values(s, is_secret_name, "<removed>");
        assert_eq!(
            kv("GET /join?invite=abc123&name=Sam&token=zzz HTTP/1.1"),
            "GET /join?invite=<removed>&name=Sam&token=<removed> HTTP/1.1"
        );
        assert_eq!(
            kv("api_key=K x=token=T"),
            "api_key=<removed> x=token=<removed>"
        );
        assert_eq!(
            kv("keyboard=us a==b token= é=1"),
            "keyboard=us a==b token= é=1"
        );
    }

    #[test]
    fn a_urls_user_and_password_go() {
        let u = |s: &str| replace_url_userinfo(s, "<removed>");
        assert_eq!(
            u("open smb://alice:hunter2@nas.local/share then ftp://bob@10.0.0.5:21"),
            "open smb://<removed>@nas.local/share then ftp://<removed>@10.0.0.5:21"
        );
        // An @ after the address part is not a sign-in; neither is one in the next word.
        assert_eq!(
            u("https://example.com/@sam?m=a@b and http://host, mail me@x.org"),
            "https://example.com/@sam?m=a@b and http://host, mail me@x.org"
        );
        assert_eq!(
            u(r#"{"url":"https://é:pw@h/x","n":"a@b"}"#),
            r#"{"url":"https://<removed>@h/x","n":"a@b"}"#
        );
        assert_eq!(u(&u("a://u:p@h")), "a://<removed>@h");
    }

    #[test]
    fn an_ipv6_address_without_brackets_is_found() {
        let v6 = |s: &str| replace_bare_ipv6(s, |a| format!("<{}>", a.len()));
        assert_eq!(v6("peer fe80::1c2:3ff%en0 up"), "peer <13>%en0 up");
        assert_eq!(
            v6("addr:2001:db8::1, to 2001:db8:0:0:0:0:0:2: refused; ::1"),
            "addr:<11>, to <20>: refused; <3>"
        );
        // Clock times, MAC addresses, source positions, code paths and an IPv4 tail are not one.
        for s in [
            "at 10:56:04 mac 0c:fe:45:aa:bb:cc",
            "main.c:12:34 std::string de::Error a::bz ::",
            "::ffff:192.0.2.1",
            "1:2:3:4:5:6:7:8:9 and 12345::1 and 1:::2",
        ] {
            assert_eq!(v6(s), s);
        }
    }

    #[test]
    fn an_escaped_quote_earlier_in_the_line_does_not_hide_a_secret() {
        assert_eq!(
            plain(r#"{"message":"a 5\" drive","detail":{"token":"SECRET2"}}"#),
            r#"{"message":"a 5\" drive","detail":{"token":"<removed>"}}"#
        );
        // An odd number of quotes before the key, in plain words.
        assert_eq!(
            plain(r#"it said "no, "token": "abc""#),
            r#"it said "no, "token": "<removed>""#
        );
    }

    #[test]
    fn a_value_ends_at_its_first_unescaped_quote() {
        assert_eq!(
            plain(r#"{"token":"ab\"cd","x":"y"}"#),
            r#"{"token":"<removed>","x":"y"}"#
        );
        // `\\"`: an escaped backslash, then the closing quote.
        assert_eq!(
            plain(r#"{"token":"ab\\","x":"y"}"#),
            r#"{"token":"<removed>","x":"y"}"#
        );
        assert_eq!(
            plain(r#"{"token":"","x":"y"}"#),
            r#"{"token":"<removed>","x":"y"}"#
        );
    }

    #[test]
    fn keys_match_whole_in_any_case_and_only_string_values() {
        assert_eq!(plain(r#""TOKEN" : "a""#), r#""TOKEN" : "<removed>""#);
        assert_eq!(plain(r#""token_count":"7""#), r#""token_count":"7""#);
        assert_eq!(plain(r#""my token":"7""#), r#""my token":"7""#);
        assert_eq!(plain(r#""token": 7, "a":"b""#), r#""token": 7, "a":"b""#);
        assert_eq!(
            plain(r#""token":"a" and "password":"b""#),
            r#""token":"<removed>" and "password":"<removed>""#
        );
    }

    #[test]
    fn a_value_cut_short_goes_to_the_end_of_its_line() {
        assert_eq!(plain("\"token\":\"abc"), "\"token\":\"<removed>");
        assert_eq!(
            plain("\"token\":\"abc\nnext \"token\":\"d\""),
            "\"token\":\"<removed>\nnext \"token\":\"<removed>\""
        );
    }

    #[test]
    fn text_around_it_keeps_its_characters() {
        assert_eq!(
            plain("é \"token\":\"páss\\\"wörd\" 多"),
            "é \"token\":\"<removed>\" 多"
        );
        assert_eq!(
            escaped("é \\\"token\\\":\\\"p\\\\é\\\\\\\"x\\\" 多"),
            "é \\\"token\\\":\\\"<removed>\\\" 多"
        );
    }

    #[test]
    fn escaped_json_with_a_quote_inside_an_earlier_value() {
        // {"note":"a 5\" drive","token":"SECRET"} stored inside a JSON string.
        assert_eq!(
            escaped(r#""k": "{\"note\":\"a 5\\\" drive\",\"token\":\"SECRET\"}""#),
            r#""k": "{\"note\":\"a 5\\\" drive\",\"token\":\"<removed>\"}""#
        );
    }

    #[test]
    fn an_escaped_value_ends_at_its_first_unescaped_quote() {
        // The value is  ab\"cd  in the inner text.
        assert_eq!(
            escaped(r#"{\"token\":\"ab\\\"cd\",\"x\":\"y\"}"#),
            r#"{\"token\":\"<removed>\",\"x\":\"y\"}"#
        );
        // The value is  ab\\  in the inner text: an escaped backslash, then the closing quote.
        assert_eq!(
            escaped(r#"{\"token\":\"ab\\\\\",\"x\":\"y\"}"#),
            r#"{\"token\":\"<removed>\",\"x\":\"y\"}"#
        );
        // An escape that is not a quote (\n in the inner text).
        assert_eq!(
            escaped(r#"{\"token\":\"a\\nb\",\"x\":\"y\"}"#),
            r#"{\"token\":\"<removed>\",\"x\":\"y\"}"#
        );
        assert_eq!(
            escaped(r#"\"Password\" : \"a\" \"token_x\":\"b\""#),
            r#"\"Password\" : \"<removed>\" \"token_x\":\"b\""#
        );
    }

    #[test]
    fn an_escaped_value_stops_where_the_outer_string_does() {
        assert_eq!(
            escaped(r#""k": "{\"token\":\"abc", "n": 1"#),
            r#""k": "{\"token\":\"<removed>", "n": 1"#
        );
        assert_eq!(escaped(r#"\"token\":\"abc"#), r#"\"token\":\"<removed>"#);
    }

    #[test]
    fn the_plain_form_leaves_the_escaped_one_alone_and_back() {
        let both = r#"{"token":"a","store":"{\"token\":\"b\"}"}"#;
        assert_eq!(
            plain(both),
            r#"{"token":"<removed>","store":"{\"token\":\"b\"}"}"#
        );
        assert_eq!(
            escaped(both),
            r#"{"token":"a","store":"{\"token\":\"<removed>\"}"}"#
        );
    }
}
