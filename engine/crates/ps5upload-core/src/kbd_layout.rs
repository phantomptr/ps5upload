//! Text as key presses of an external keyboard, for the layout the console thinks that keyboard has.
//!
//! The console's virtual keyboard (`vinput`) sends HID usage IDs: places on a keyboard, not
//! characters. Which character a place gives is the console's own setting (Settings › Accessories ›
//! Keyboard › Type), so the same presses are `:` on one console and `Ö` on another. [`Layout::key`]
//! says what to press for a character; `None` is a character that layout has no plain key for.
//!
//! ASCII only. A dead key (it waits for the next letter: `^` and `` ` `` on a German keyboard) has no
//! entry: whether the console finishes it with a space is not known, and a wrong character is worse
//! than a refused one.

/// The modifier byte of a report (`vinput::Report::mods`).
pub const SHIFT: u8 = 0x02;
/// AltGr: the right Alt key.
pub const ALT_GR: u8 = 0x40;
/// Enter's usage ID.
pub const ENTER: u8 = 0x28;
const SPACE: u8 = 0x2c;

/// What to hold for one character.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Key {
    pub mods: u8,
    pub usage: u8,
}

/// The layouts the app can type with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layout {
    Us,
    Uk,
    German,
    French,
    Spanish,
    Italian,
    Japanese,
}

/// The letters the keys 0x04..=0x1d give, in usage order.
const QWERTY: &[u8; 26] = b"abcdefghijklmnopqrstuvwxyz";
const QWERTZ: &[u8; 26] = b"abcdefghijklmnopqrstuvwxzy";
/// 0x10 (a US keyboard's M) is a comma there, and in [`FRENCH`].
const AZERTY: &[u8; 26] = b"qbcdefghijkl,noparstuvzxyw";

/// One key: its usage ID, and what it gives alone, with Shift, with AltGr and with both. A space
/// stands for nothing, a dead key, or a character that is not ASCII.
type Row = (u8, &'static [u8; 4]);

const US: &[Row] = &[
    (0x1e, b"1!  "),
    (0x1f, b"2@  "),
    (0x20, b"3#  "),
    (0x21, b"4$  "),
    (0x22, b"5%  "),
    (0x23, b"6^  "),
    (0x24, b"7&  "),
    (0x25, b"8*  "),
    (0x26, b"9(  "),
    (0x27, b"0)  "),
    (0x2d, b"-_  "),
    (0x2e, b"=+  "),
    (0x2f, b"[{  "),
    (0x30, b"]}  "),
    (0x31, b"\\|  "),
    (0x33, b";:  "),
    (0x34, b"'\"  "),
    (0x35, b"`~  "),
    (0x36, b",<  "),
    (0x37, b".>  "),
    (0x38, b"/?  "),
];

const UK: &[Row] = &[
    (0x1e, b"1!  "),
    (0x1f, b"2\"  "),
    (0x20, b"3   "),
    (0x21, b"4$  "),
    (0x22, b"5%  "),
    (0x23, b"6^  "),
    (0x24, b"7&  "),
    (0x25, b"8*  "),
    (0x26, b"9(  "),
    (0x27, b"0)  "),
    (0x2d, b"-_  "),
    (0x2e, b"=+  "),
    (0x2f, b"[{  "),
    (0x30, b"]}  "),
    (0x32, b"#~  "),
    (0x33, b";:  "),
    (0x34, b"'@  "),
    (0x35, b"`   "),
    (0x36, b",<  "),
    (0x37, b".>  "),
    (0x38, b"/?  "),
    (0x64, b"\\|  "),
];

const GERMAN: &[Row] = &[
    (0x14, b"  @ "),
    (0x1e, b"1!  "),
    (0x1f, b"2\"  "),
    (0x20, b"3   "),
    (0x21, b"4$  "),
    (0x22, b"5%  "),
    (0x23, b"6&  "),
    (0x24, b"7/{ "),
    (0x25, b"8([ "),
    (0x26, b"9)] "),
    (0x27, b"0=} "),
    (0x2d, b" ?\\ "),
    (0x30, b"+*~ "),
    (0x32, b"#'  "),
    (0x36, b",;  "),
    (0x37, b".:  "),
    (0x38, b"-_  "),
    (0x64, b"<>| "),
];

const FRENCH: &[Row] = &[
    (0x10, b",?  "),
    (0x1e, b"&1  "),
    (0x1f, b" 2  "),
    (0x20, b"\"3# "),
    (0x21, b"'4{ "),
    (0x22, b"(5[ "),
    (0x23, b"-6| "),
    (0x24, b" 7  "),
    (0x25, b"_8\\ "),
    (0x26, b" 9^ "),
    (0x27, b" 0@ "),
    (0x2d, b") ] "),
    (0x2e, b"=+} "),
    (0x30, b"$   "),
    (0x32, b"*   "),
    (0x33, b"mM  "),
    (0x34, b" %  "),
    (0x36, b";.  "),
    (0x37, b":/  "),
    (0x38, b"!   "),
    (0x64, b"<>  "),
];

const SPANISH: &[Row] = &[
    (0x1e, b"1!| "),
    (0x1f, b"2\"@ "),
    (0x20, b"3 # "),
    (0x21, b"4$  "),
    (0x22, b"5%  "),
    (0x23, b"6&  "),
    (0x24, b"7/  "),
    (0x25, b"8(  "),
    (0x26, b"9)  "),
    (0x27, b"0=  "),
    (0x2d, b"'?  "),
    (0x2f, b"  [ "),
    (0x30, b"+*] "),
    (0x32, b"  } "),
    (0x34, b"  { "),
    (0x35, b"  \\ "),
    (0x36, b",;  "),
    (0x37, b".:  "),
    (0x38, b"-_  "),
    (0x64, b"<>  "),
];

const ITALIAN: &[Row] = &[
    (0x1e, b"1!  "),
    (0x1f, b"2\"  "),
    (0x20, b"3   "),
    (0x21, b"4$  "),
    (0x22, b"5%  "),
    (0x23, b"6&  "),
    (0x24, b"7/  "),
    (0x25, b"8(  "),
    (0x26, b"9)  "),
    (0x27, b"0=  "),
    (0x2d, b"'?  "),
    (0x2e, b" ^  "),
    (0x2f, b"  [{"),
    (0x30, b"+*]}"),
    (0x33, b"  @ "),
    (0x34, b"  # "),
    (0x35, b"\\|  "),
    (0x36, b",;  "),
    (0x37, b".:  "),
    (0x38, b"-_  "),
    (0x64, b"<>  "),
];

const JAPANESE: &[Row] = &[
    (0x1e, b"1!  "),
    (0x1f, b"2\"  "),
    (0x20, b"3#  "),
    (0x21, b"4$  "),
    (0x22, b"5%  "),
    (0x23, b"6&  "),
    (0x24, b"7'  "),
    (0x25, b"8(  "),
    (0x26, b"9)  "),
    (0x27, b"0   "),
    (0x2d, b"-=  "),
    (0x2e, b"^~  "),
    (0x2f, b"@`  "),
    (0x30, b"[{  "),
    (0x32, b"]}  "),
    (0x33, b";+  "),
    (0x34, b":*  "),
    (0x36, b",<  "),
    (0x37, b".>  "),
    (0x38, b"/?  "),
    (0x87, b"\\_  "),
    (0x89, b" |  "),
];

const LEVELS: [u8; 4] = [0, SHIFT, ALT_GR, SHIFT | ALT_GR];

impl Layout {
    pub const ALL: [Layout; 7] = [
        Layout::Us,
        Layout::Uk,
        Layout::German,
        Layout::French,
        Layout::Spanish,
        Layout::Italian,
        Layout::Japanese,
    ];

    pub fn id(self) -> &'static str {
        match self {
            Layout::Us => "us",
            Layout::Uk => "uk",
            Layout::German => "de",
            Layout::French => "fr",
            Layout::Spanish => "es",
            Layout::Italian => "it",
            Layout::Japanese => "ja",
        }
    }

    pub fn from_id(id: &str) -> Option<Layout> {
        Layout::ALL.into_iter().find(|l| l.id() == id)
    }

    /// The layout of the console's keyboard type setting (registry `KEYBOARD_type`), when it is one
    /// of these. The numbers are the system's own keyboard types; that the setting holds them was not
    /// checked on a console yet, so this is only what the app proposes.
    pub fn from_console_type(kind: i64) -> Option<Layout> {
        match kind {
            2 => Some(Layout::German),
            4 => Some(Layout::Us),
            5 => Some(Layout::Uk),
            6 => Some(Layout::Spanish),
            9 => Some(Layout::French),
            13 => Some(Layout::Italian),
            22 | 23 => Some(Layout::Japanese),
            _ => None,
        }
    }

    fn table(self) -> (&'static [u8; 26], &'static [Row]) {
        match self {
            Layout::Us => (QWERTY, US),
            Layout::Uk => (QWERTY, UK),
            Layout::German => (QWERTZ, GERMAN),
            Layout::French => (AZERTY, FRENCH),
            Layout::Spanish => (QWERTY, SPANISH),
            Layout::Italian => (QWERTY, ITALIAN),
            Layout::Japanese => (QWERTY, JAPANESE),
        }
    }

    /// The key for `c`, the one with the fewest modifiers; `None` when this layout has none.
    pub fn key(self, c: char) -> Option<Key> {
        let c = u8::try_from(c).ok()?;
        if c == b' ' {
            return Some(Key {
                mods: 0,
                usage: SPACE,
            });
        }
        if !c.is_ascii_graphic() {
            return None;
        }
        let (letters, rows) = self.table();
        if c.is_ascii_alphabetic() {
            if let Some(i) = letters.iter().position(|&l| l == c.to_ascii_lowercase()) {
                return Some(Key {
                    mods: if c.is_ascii_uppercase() { SHIFT } else { 0 },
                    usage: 0x04 + i as u8,
                });
            }
        }
        LEVELS.iter().enumerate().find_map(|(level, &mods)| {
            rows.iter()
                .find(|(_, gives)| gives[level] == c)
                .map(|&(usage, _)| Key { mods, usage })
        })
    }

    /// The printable ASCII characters this layout can't type.
    pub fn cant_type(self) -> String {
        (' '..='~').filter(|&c| self.key(c).is_none()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the console gives back for a key: the tables read the other way.
    fn typed(l: Layout, k: Key) -> Option<char> {
        if k.usage == SPACE && k.mods == 0 {
            return Some(' ');
        }
        let (letters, rows) = l.table();
        let level = LEVELS.iter().position(|&m| m == k.mods)?;
        if let Some((_, gives)) = rows.iter().find(|(u, _)| *u == k.usage) {
            if gives[level] != b' ' {
                return Some(gives[level] as char);
            }
        }
        let c = *letters.get(usize::from(k.usage.checked_sub(0x04)?))?;
        match (c.is_ascii_alphabetic(), level) {
            (true, 0) => Some(c as char),
            (true, 1) => Some(c.to_ascii_uppercase() as char),
            _ => None,
        }
    }

    #[test]
    fn every_printable_character_comes_back_or_is_refused() {
        for (l, refused) in [
            (Layout::Us, ""),
            (Layout::Uk, ""),
            (Layout::German, "^`"),
            (Layout::French, "`~"),
            (Layout::Spanish, "^`~"),
            (Layout::Italian, "`~"),
            (Layout::Japanese, ""),
        ] {
            assert_eq!(l.cant_type(), refused, "{l:?}");
            for c in (' '..='~').filter(|c| !refused.contains(*c)) {
                let k = l.key(c).unwrap();
                assert_eq!(typed(l, k), Some(c), "{l:?} {c:?} {k:?}");
            }
        }
    }

    /// The same keys as the system keyboard maps of a desktop computer give (xkb `us`, `gb`, `de`,
    /// `fr`, `es`, `it`, `jp`), written down apart from the tables above: per layout, one
    /// `character usage modifiers` for each character that is not a letter or a digit.
    const REFERENCE: &[(Layout, &str)] = &[
        (
            Layout::Us,
            r##"!1e02 "3402 #2002 $2102 %2202 &2402 '3400 (2602 )2702 *2502 +2e02 ,3600 -2d00 .3700 /3800 :3302 ;3300 <3602 =2e00 >3702 ?3802 @1f02 [2f00 \3100 ]3000 ^2302 _2d02 `3500 {2f02 |3102 }3002 ~3502"##,
        ),
        (
            Layout::Uk,
            r##"!1e02 "1f02 #3200 $2102 %2202 &2402 '3400 (2602 )2702 *2502 +2e02 ,3600 -2d00 .3700 /3800 :3302 ;3300 <3602 =2e00 >3702 ?3802 @3402 [2f00 \6400 ]3000 ^2302 _2d02 `3500 {2f02 |6402 }3002 ~3202"##,
        ),
        (
            Layout::German,
            r##"!1e02 "1f02 #3200 $2102 %2202 &2302 '3202 (2502 )2602 *3002 +3000 ,3600 -3800 .3700 /2402 :3702 ;3602 <6400 =2702 >6402 ?2d02 @1440 [2540 \2d40 ]2640 _3802 {2440 |6440 }2740 ~3040"##,
        ),
        (
            Layout::French,
            r##"!3800 "2000 #2040 $3000 %3402 &1e00 '2100 (2200 )2d00 *3200 +2e02 ,1000 -2300 .3602 /3702 :3700 ;3600 <6400 =2e00 >6402 ?1002 @2740 [2240 \2540 ]2d40 ^2640 _2500 {2140 |2340 }2e40"##,
        ),
        (
            Layout::Spanish,
            r##"!1e02 "1f02 #2040 $2102 %2202 &2302 '2d00 (2502 )2602 *3002 +3000 ,3600 -3800 .3700 /2402 :3702 ;3602 <6400 =2702 >6402 ?2d02 @1f40 [2f40 \3540 ]3040 _3802 {3440 |1e40 }3240"##,
        ),
        (
            Layout::Italian,
            r##"!1e02 "1f02 #3440 $2102 %2202 &2302 '2d00 (2502 )2602 *3002 +3000 ,3600 -3800 .3700 /2402 :3702 ;3602 <6400 =2702 >6402 ?2d02 @3340 [2f40 \3500 ]3040 ^2e02 _3802 {2f42 |3502 }3042"##,
        ),
        (
            Layout::Japanese,
            r##"!1e02 "1f02 #2002 $2102 %2202 &2302 '2402 (2502 )2602 *3402 +3302 ,3600 -2d00 .3700 /3800 :3400 ;3300 <3602 =2d02 >3702 ?3802 @2f00 [3000 \8700 ]3200 ^2e00 _8702 `2f02 {3002 |8902 }3202 ~2e02"##,
        ),
    ];

    #[test]
    fn the_symbols_are_where_a_computers_own_layouts_have_them() {
        for (l, want) in REFERENCE {
            let mut n = 0;
            for w in want.split(' ') {
                let c = w.chars().next().unwrap();
                let usage = u8::from_str_radix(&w[1..3], 16).unwrap();
                let mods = u8::from_str_radix(&w[3..5], 16).unwrap();
                assert_eq!(l.key(c), Some(Key { mods, usage }), "{l:?} {c:?}");
                n += 1;
            }
            assert_eq!(n + 62 + 1 + l.cant_type().len(), 95, "{l:?}");
        }
    }

    #[test]
    fn what_is_not_ascii_is_never_a_key() {
        for l in Layout::ALL {
            for c in [
                '\n', '\t', '\r', '\0', '\x7f', 'é', 'ß', '€', 'あ', '😀', '\u{a0}',
            ] {
                assert_eq!(l.key(c), None, "{l:?} {c:?}");
            }
        }
    }

    #[test]
    fn ids_and_console_types() {
        for l in Layout::ALL {
            assert_eq!(Layout::from_id(l.id()), Some(l));
        }
        assert_eq!(Layout::from_id("xx"), None);
        assert_eq!(Layout::from_console_type(2), Some(Layout::German));
        assert_eq!(Layout::from_console_type(5), Some(Layout::Uk));
        // None set, Swiss German, Canadian French, Latin American Spanish: not one of these.
        for other in [0, 3, 7, 11, 99, -1] {
            assert_eq!(Layout::from_console_type(other), None, "{other}");
        }
    }
}
