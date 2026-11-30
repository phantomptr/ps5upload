//! The console's registry, read only: the helper's `reg.read` (`payload/src/reg_scan.c`,
//! `payload/include/reg_scan.h`).
//!
//! For automation and diagnosis: read settings keys, take a snapshot of a bounded set of them,
//! change something on the console, and diff. Nothing here writes a key. The helper answers a
//! secret (passwords, tokens, account ids, sign-in email, network and Remote Play keys) only as a
//! short hash, so a diff still sees it change.
//!
//! Key ids are `<category:8><entry:8><sub:8><index:8>` ([`registry_keys`] names the known ones).
//! Per-user settings sit 0x10000 apart per user slot from 0x07800000 (slot 1); a slot's key
//! 0x0100 holds the user id signed in there, so [`slot_of_user`] finds which block is whose.
//!
//! A snapshot ([`Plan::items`]) reads every known key by its type and size, plus a sweep of the
//! chosen users' whole blocks and of the system and accessibility settings for keys no list
//! names (each probed as an int, then a string, then binary of the size the console accepts), at
//! most [`MAX_PROBES`] keys in all.
//!
//! Sony's answers, measured on the Fat (13.60, 2026-11-29): 0x800d0203 no such key, 0x800d0207
//! a key of another type, 0x800d0208 a binary key read with another size.

use std::collections::BTreeMap;
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m, MgmtError};

#[path = "registry_keys.rs"]
pub mod registry_keys;

/// What one call to the helper may take: it stops at its own budget (`budget_ms`) first.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// The helper's own time budget per call.
pub const CALL_BUDGET_MS: u64 = 8000;
/// Keys one call carries at most (the helper's REG_SCAN_MAX_PROBES / REG_SCAN_MAX_ITEMS).
const CALL_MAX_PROBES: u64 = 8192;
const CALL_MAX_ITEMS: usize = 256;
/// Keys one read or snapshot probes at most, across calls (a snapshot of two users with every
/// sweep is about 265,000; at ~19 µs a key that is some 5 s).
pub const MAX_PROBES: u64 = 600_000;
/// A sweep's keys per item.
const SWEEP_PART: u32 = 0x1000;
/// The first user slot's block, the distance between two, and how many there are.
pub const USER_BASE: u32 = 0x0780_0000;
pub const USER_STRIDE: u32 = 0x1_0000;
pub const USER_SLOTS: u8 = 16;
/// In a user slot's block: the user id signed in there.
pub const USER_ID_OFFSET: u32 = 0x0100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueType {
    Int,
    Str,
    Bin,
}

/// How a key is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Read {
    Int,
    /// A string, into a buffer of `size` bytes (2048 when 0).
    Str {
        size: u16,
    },
    /// Exactly `size` bytes (1..=2048).
    Bin {
        size: u16,
    },
    /// An int, else a string, else (with a size) binary of exactly `size` bytes.
    Auto {
        size: u16,
    },
}

/// Keys `key`, `key + step`, ... (`count` of them), all read the same way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Item {
    pub key: u32,
    pub count: u32,
    pub step: u32,
    pub read: Read,
}

impl Item {
    pub fn one(key: u32, read: Read) -> Item {
        Item {
            key,
            count: 1,
            step: 1,
            read,
        }
    }

    fn token(&self) -> String {
        let t = match self.read {
            Read::Int => "i".to_string(),
            Read::Str { size: 0 } => "s".to_string(),
            Read::Str { size } => format!("s{size}"),
            Read::Bin { size } => format!("b{size}"),
            Read::Auto { size: 0 } => "a".to_string(),
            Read::Auto { size } => format!("a{size}"),
        };
        let mut s = format!("{t}:0x{:x}", self.key);
        if self.count > 1 {
            s.push_str(&format!("+{}", self.count));
            if self.step != 1 {
                s.push_str(&format!("/0x{:x}", self.step));
            }
        }
        s
    }

    fn check(&self) -> Result<()> {
        if self.count == 0 || self.step == 0 {
            bail!("a key range needs a count and a step of at least 1");
        }
        if u64::from(self.count) > CALL_MAX_PROBES {
            bail!("a key range holds at most {CALL_MAX_PROBES} keys");
        }
        let last = u64::from(self.key) + u64::from(self.count - 1) * u64::from(self.step);
        if last > u64::from(u32::MAX) {
            bail!("the key range runs past 0xFFFFFFFF");
        }
        match self.read {
            Read::Bin { size } if size == 0 || size > 2048 => {
                bail!("a binary key needs a size of 1 to 2048 bytes")
            }
            Read::Str { size } | Read::Auto { size } if size > 2048 => {
                bail!("a size is at most 2048 bytes")
            }
            _ => Ok(()),
        }
    }
}

/// One key's value as the helper answered it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Value {
    Int(i64),
    Str(String),
    /// Binary, as hex.
    Bin {
        hex: String,
    },
    /// A secret: only its size and a hash of it.
    Redacted {
        redacted: bool,
        size: u32,
        hash: String,
    },
}

/// One key found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub key: u32,
    /// The key as hex, for reading.
    pub key_hex: String,
    /// The known name, `USER1.ACCESSIBILITY_keyremap_enable` style, when a list names it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub kind: ValueType,
    pub value: Value,
}

/// What a read found.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadResult {
    pub entries: Vec<Entry>,
    /// Keys asked about.
    pub probed: u64,
    pub elapsed_ms: u64,
    /// The helper calls it took.
    pub calls: u32,
    /// Sony's answers for keys not found ("i:0x800d0203" -> count), when asked for.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub misses: BTreeMap<String, u64>,
}

#[derive(Deserialize)]
struct RawEntry {
    key: u32,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    value: Option<serde_json::Value>,
    #[serde(default)]
    hex: Option<String>,
    #[serde(default)]
    redacted: bool,
    #[serde(default)]
    size: u32,
    #[serde(default)]
    hash: Option<String>,
}

#[derive(Deserialize)]
struct RawAnswer {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    err: Option<String>,
    #[serde(default)]
    entries: Vec<RawEntry>,
    #[serde(default)]
    probed: u64,
    #[serde(default)]
    next: i64,
    #[serde(default)]
    elapsed_ms: u64,
    #[serde(default)]
    miss: BTreeMap<String, u64>,
}

#[derive(Debug)]
pub enum RegistryError {
    /// The helper is older than `reg.read`.
    Unsupported,
    /// The helper refused the request (`bad_request`, `too_many`, ...).
    Refused(String),
    Other(anyhow::Error),
}

impl std::fmt::Display for RegistryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RegistryError::Unsupported => {
                f.write_str("the helper on the PS5 is older than registry reads")
            }
            RegistryError::Refused(r) => write!(f, "the helper refused the read: {r}"),
            RegistryError::Other(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for RegistryError {}

fn entry_of(raw: RawEntry) -> Result<Entry> {
    let kind = match raw.kind.as_str() {
        "int" => ValueType::Int,
        "str" => ValueType::Str,
        "bin" => ValueType::Bin,
        other => bail!("the helper answered an unknown type {other:?}"),
    };
    let value = if raw.redacted {
        Value::Redacted {
            redacted: true,
            size: raw.size,
            hash: raw.hash.unwrap_or_default(),
        }
    } else {
        match kind {
            ValueType::Int => Value::Int(
                raw.value
                    .and_then(|v| v.as_i64())
                    .ok_or_else(|| anyhow!("an int key without a value"))?,
            ),
            ValueType::Str => Value::Str(
                raw.value
                    .and_then(|v| v.as_str().map(str::to_string))
                    .ok_or_else(|| anyhow!("a string key without a value"))?,
            ),
            ValueType::Bin => Value::Bin {
                hex: raw.hex.ok_or_else(|| anyhow!("a binary key without hex"))?,
            },
        }
    };
    Ok(Entry {
        key: raw.key,
        key_hex: format!("0x{:08x}", raw.key),
        name: name_of(raw.key),
        kind,
        value,
    })
}

/// The answer of one call; the helper's refusal body is the error cause (`mgmt_call_text_keep`).
fn call_once(addr: &str, query: &str, skip: u64, misses: bool) -> Result<RawAnswer, RegistryError> {
    let body = serde_json::json!({
        "q": query,
        "skip": skip,
        "budget_ms": CALL_BUDGET_MS,
        "misses": misses,
    });
    let body = serde_json::to_vec(&body).map_err(|e| RegistryError::Other(e.into()))?;
    let reply = match mgmt::call_with(
        addr,
        m::REG_READ,
        m::REG_READ.label,
        &body,
        Some(CALL_TIMEOUT),
    ) {
        Ok(b) => b,
        Err(e) if is_unsupported(&e) => return Err(RegistryError::Unsupported),
        Err(e) => {
            if let Some(me) = e.downcast_ref::<MgmtError>() {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(me.cause.trim()) {
                    if let Some(err) = v.get("err").and_then(|x| x.as_str()) {
                        return Err(RegistryError::Refused(err.to_string()));
                    }
                }
            }
            return Err(RegistryError::Other(e));
        }
    };
    let a: RawAnswer =
        serde_json::from_slice(&reply).map_err(|e| RegistryError::Other(e.into()))?;
    if !a.ok {
        return Err(RegistryError::Refused(
            a.err.unwrap_or_else(|| "refused".to_string()),
        ));
    }
    Ok(a)
}

/// Splits items into calls the helper takes (at most [`CALL_MAX_ITEMS`] items and
/// [`CALL_MAX_PROBES`] keys each).
fn batches(items: &[Item]) -> Vec<Vec<Item>> {
    let mut out: Vec<Vec<Item>> = Vec::new();
    let mut cur: Vec<Item> = Vec::new();
    let mut probes = 0u64;
    for it in items {
        let n = u64::from(it.count);
        if !cur.is_empty() && (cur.len() >= CALL_MAX_ITEMS || probes + n > CALL_MAX_PROBES) {
            out.push(std::mem::take(&mut cur));
            probes = 0;
        }
        cur.push(*it);
        probes += n;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Reads `items` (any number of calls), the keys that exist in key order.
pub fn read(addr: &str, items: &[Item], misses: bool) -> Result<ReadResult, RegistryError> {
    let mut total = 0u64;
    for it in items {
        it.check().map_err(RegistryError::Other)?;
        total += u64::from(it.count);
    }
    if total > MAX_PROBES {
        return Err(RegistryError::Other(anyhow!(
            "{total} keys asked for; one read takes at most {MAX_PROBES}"
        )));
    }
    let mut res = ReadResult::default();
    let mut found: BTreeMap<u32, Entry> = BTreeMap::new();
    for batch in batches(items) {
        let query = batch.iter().map(Item::token).collect::<Vec<_>>().join(",");
        let mut skip = 0u64;
        loop {
            let a = call_once(addr, &query, skip, misses)?;
            res.calls += 1;
            res.probed += a.probed;
            res.elapsed_ms += a.elapsed_ms;
            for (k, n) in a.miss {
                *res.misses.entry(k).or_default() += n;
            }
            for raw in a.entries {
                let e = entry_of(raw).map_err(RegistryError::Other)?;
                found.insert(e.key, e);
            }
            if a.next < 0 {
                break;
            }
            let next = a.next as u64;
            if next <= skip {
                return Err(RegistryError::Other(anyhow!(
                    "the helper made no progress on a registry read"
                )));
            }
            skip = next;
        }
    }
    res.entries = found.into_values().collect();
    Ok(res)
}

/// The known name of a key, if a list names it.
pub fn name_of(key: u32) -> Option<String> {
    use registry_keys::{GLOBAL_KEYS, SLOT_KEYS, USER_KEYS};
    if let Ok(i) = GLOBAL_KEYS.binary_search_by_key(&key, |k| k.0) {
        return Some(GLOBAL_KEYS[i].3.to_string());
    }
    if (USER_BASE..USER_BASE + USER_STRIDE * u32::from(USER_SLOTS)).contains(&key) {
        let slot = (key - USER_BASE) / USER_STRIDE + 1;
        let off = (key - USER_BASE) % USER_STRIDE;
        if let Ok(i) = USER_KEYS.binary_search_by_key(&off, |k| k.0) {
            return Some(format!("USER{slot}.{}", USER_KEYS[i].3));
        }
        return None;
    }
    for &(base, count, stride, _, _, name) in SLOT_KEYS {
        if key >= base && (key - base).is_multiple_of(stride) {
            let n = (key - base) / stride;
            if n < u32::from(count) {
                return Some(format!("{name}[{}]", n + 1));
            }
        }
    }
    None
}

/// The first key of user slot `slot` (1..=16).
pub fn user_key(slot: u8, offset: u32) -> u32 {
    USER_BASE + u32::from(slot.clamp(1, USER_SLOTS) - 1) * USER_STRIDE + offset
}

fn read_of(t: ValueType, size: u16) -> Read {
    match t {
        ValueType::Int => Read::Int,
        ValueType::Str => Read::Str { size },
        ValueType::Bin => Read::Bin { size },
    }
}

/// Which keys a snapshot reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plan {
    /// The user slots whose blocks are read (1..=16).
    pub slots: Vec<u8>,
    /// Also probe the per-user blocks for keys no list names.
    pub sweep: bool,
    /// Also read the keys that exist once (system, accessibility, audio, video, ...).
    pub global: bool,
}

impl Plan {
    /// The items of this plan, in key order.
    pub fn items(&self) -> Vec<Item> {
        use registry_keys::{GLOBAL_KEYS, USER_KEYS};
        let mut items = Vec::new();
        if self.global {
            for &(key, t, size, _) in GLOBAL_KEYS {
                items.push(Item::one(key, read_of(t, size)));
            }
        }
        for &slot in &self.slots {
            for &(off, t, size, _) in USER_KEYS {
                items.push(Item::one(user_key(slot, off), read_of(t, size)));
            }
            if self.sweep {
                // The whole block, every key probed as an int, then a string, then binary of the
                // size the console accepts (measured on the Fat, 13.60: 2048 missing keys in
                // 38 ms, so a block is about 1.3 s).
                for part in 0..(USER_STRIDE / SWEEP_PART) {
                    items.push(Item {
                        key: user_key(slot, part * SWEEP_PART),
                        count: SWEEP_PART,
                        step: 1,
                        read: Read::Auto { size: 0 },
                    });
                }
            }
        }
        if self.global && self.sweep {
            // System and accessibility settings, 0x100 apart (where their keys sit).
            for cat in [0x02u32, 0x09] {
                for part in 0..(0x1_0000 / SWEEP_PART) {
                    items.push(Item {
                        key: (cat << 24) + part * SWEEP_PART * 0x100,
                        count: SWEEP_PART,
                        step: 0x100,
                        read: Read::Auto { size: 0 },
                    });
                }
            }
        }
        // A key both known and swept is read twice; the answers are the same value and the
        // later one is kept.
        items
    }
}

/// The user slot (1..=16) where `user_id` is signed in, read from each slot's user-id key.
pub fn slot_of_user(addr: &str, user_id: u32) -> Result<Option<u8>, RegistryError> {
    let items = [Item {
        key: user_key(1, USER_ID_OFFSET),
        count: u32::from(USER_SLOTS),
        step: USER_STRIDE,
        read: Read::Int,
    }];
    let r = read(addr, &items, false)?;
    for e in r.entries {
        if let Value::Int(v) = e.value {
            if v as u32 == user_id && user_id != 0 {
                return Ok(Some(((e.key - USER_BASE) / USER_STRIDE + 1) as u8));
            }
        }
    }
    Ok(None)
}

/// A read kept to diff against later.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub plan: Plan,
    pub taken_unix_ms: u64,
    pub entries: BTreeMap<u32, Entry>,
    pub probed: u64,
    pub elapsed_ms: u64,
}

impl Snapshot {
    pub fn from_read(plan: Plan, r: ReadResult, taken_unix_ms: u64) -> Snapshot {
        Snapshot {
            plan,
            taken_unix_ms,
            probed: r.probed,
            elapsed_ms: r.elapsed_ms,
            entries: r.entries.into_iter().map(|e| (e.key, e)).collect(),
        }
    }
}

/// One key that differs between two snapshots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    pub key: u32,
    pub key_hex: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `added`, `removed` or `changed`.
    pub change: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Entry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Entry>,
}

/// What differs from `before` to `after`, in key order.
pub fn diff(before: &Snapshot, after: &Snapshot) -> Vec<Change> {
    let mut out = Vec::new();
    let keys: std::collections::BTreeSet<u32> = before
        .entries
        .keys()
        .chain(after.entries.keys())
        .copied()
        .collect();
    for k in keys {
        let (b, a) = (before.entries.get(&k), after.entries.get(&k));
        let change = match (b, a) {
            (Some(b), Some(a)) if b.kind == a.kind && b.value == a.value => continue,
            (Some(_), Some(_)) => "changed",
            (None, Some(_)) => "added",
            (Some(_), None) => "removed",
            (None, None) => continue,
        };
        out.push(Change {
            key: k,
            key_hex: format!("0x{k:08x}"),
            name: name_of(k),
            change,
            before: b.cloned(),
            after: a.cloned(),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mgmt::{scoped_transport, MgmtTransport};
    use std::sync::{Arc, Mutex};

    #[test]
    fn tokens_match_the_helper_grammar() {
        assert_eq!(Item::one(0x07806c02, Read::Int).token(), "i:0x7806c02");
        assert_eq!(Item::one(1, Read::Bin { size: 16 }).token(), "b16:0x1");
        assert_eq!(Item::one(1, Read::Str { size: 0 }).token(), "s:0x1");
        assert_eq!(
            Item {
                key: 0x10,
                count: 16,
                step: 0x10000,
                read: Read::Auto { size: 0 }
            }
            .token(),
            "a:0x10+16/0x10000"
        );
        assert_eq!(
            Item {
                key: 0x10,
                count: 4,
                step: 1,
                read: Read::Auto { size: 8 }
            }
            .token(),
            "a8:0x10+4"
        );
    }

    #[test]
    fn checks_refuse_what_the_helper_would() {
        assert!(Item::one(1, Read::Bin { size: 0 }).check().is_err());
        assert!(Item::one(1, Read::Str { size: 4096 }).check().is_err());
        assert!(Item {
            key: u32::MAX,
            count: 2,
            step: 1,
            read: Read::Int
        }
        .check()
        .is_err());
        assert!(Item::one(1, Read::Int).check().is_ok());
    }

    #[test]
    fn names_known_keys() {
        assert_eq!(
            name_of(0x07806c02).as_deref(),
            Some("USER1.ACCESSIBILITY_keyremap_enable")
        );
        assert_eq!(
            name_of(0x07816c03).as_deref(),
            Some("USER2.ACCESSIBILITY_keyremap_data")
        );
        assert_eq!(name_of(0x02020000).as_deref(), Some("SYSTEM_language"));
        assert_eq!(name_of(0x07806cff), None);
        assert_eq!(user_key(3, 0x100), 0x0782_0100);
    }

    #[test]
    fn batches_keep_to_the_helper_limits() {
        let many: Vec<Item> = (0..600).map(|k| Item::one(k, Read::Int)).collect();
        let b = batches(&many);
        assert_eq!(b.len(), 3);
        assert!(b.iter().all(|x| x.len() <= CALL_MAX_ITEMS));
        let big = [
            Item {
                key: 0,
                count: 8000,
                step: 1,
                read: Read::Int,
            },
            Item {
                key: 0x10000,
                count: 500,
                step: 1,
                read: Read::Int,
            },
        ];
        assert_eq!(batches(&big).len(), 2);
    }

    #[test]
    fn plan_is_bounded() {
        let p = Plan {
            slots: vec![1, 2],
            sweep: true,
            global: true,
        };
        let n: u64 = p.items().iter().map(|i| u64::from(i.count)).sum();
        assert!(n <= MAX_PROBES, "{n}");
        assert!(p.items().iter().all(|i| i.check().is_ok()));
    }

    struct Fake {
        calls: Mutex<Vec<serde_json::Value>>,
        replies: Mutex<Vec<&'static str>>,
    }

    impl MgmtTransport for Fake {
        fn call(
            &self,
            _addr: &str,
            method: mgmt::Method,
            _label: &str,
            body: &[u8],
            _timeout: Duration,
        ) -> Result<Option<Vec<u8>>> {
            assert_eq!(method.id, m::REG_READ.id);
            self.calls
                .lock()
                .unwrap()
                .push(serde_json::from_slice(body).unwrap());
            let r = self.replies.lock().unwrap().remove(0);
            Ok(Some(r.as_bytes().to_vec()))
        }
    }

    #[test]
    fn read_follows_next_and_parses_every_kind() {
        // The keys are spelled the way payload/src/reg_scan.c writes them.
        let fake = Arc::new(Fake {
            calls: Mutex::new(Vec::new()),
            replies: Mutex::new(vec![
                r#"{"ok":true,"entries":[{"key":125856770,"type":"int","value":1},{"key":125829632,"type":"str","value":"Player"}],"probed":10,"found":2,"next":10,"elapsed_ms":5,"miss":{"i:0x800d0203":8}}"#,
                r#"{"ok":true,"entries":[{"key":125856771,"type":"bin","size":16,"hex":"00ff"},{"key":125830656,"type":"str","redacted":true,"size":19,"hash":"39c549f2"}],"probed":5,"found":2,"next":-1,"elapsed_ms":3}"#,
            ]),
        });
        let _g = scoped_transport(fake.clone());
        let r = read(
            "ps5:9120",
            &[Item {
                key: 0x07806c00,
                count: 15,
                step: 1,
                read: Read::Auto { size: 0 },
            }],
            true,
        )
        .unwrap();
        assert_eq!(r.calls, 2);
        assert_eq!(r.probed, 15);
        assert_eq!(r.misses.get("i:0x800d0203"), Some(&8));
        assert_eq!(r.entries.len(), 4);
        let calls = fake.calls.lock().unwrap();
        assert_eq!(calls[0]["q"], "a:0x7806c00+15");
        assert_eq!(calls[1]["skip"], 10);
        let by_key: BTreeMap<u32, &Entry> = r.entries.iter().map(|e| (e.key, e)).collect();
        assert_eq!(by_key[&125856770].value, Value::Int(1));
        assert_eq!(
            by_key[&125856770].name.as_deref(),
            Some("USER1.ACCESSIBILITY_keyremap_enable")
        );
        assert_eq!(by_key[&125829632].value, Value::Str("Player".into()));
        assert_eq!(by_key[&125856771].value, Value::Bin { hex: "00ff".into() });
        assert!(matches!(
            by_key[&125830656].value,
            Value::Redacted {
                redacted: true,
                size: 19,
                ..
            }
        ));
    }

    #[test]
    fn diff_sees_added_removed_and_changed() {
        let e = |key: u32, v: i64| Entry {
            key,
            key_hex: format!("0x{key:08x}"),
            name: name_of(key),
            kind: ValueType::Int,
            value: Value::Int(v),
        };
        let plan = Plan {
            slots: vec![1],
            sweep: false,
            global: false,
        };
        let a = Snapshot::from_read(
            plan.clone(),
            ReadResult {
                entries: vec![e(1, 1), e(2, 2), e(3, 3)],
                ..Default::default()
            },
            0,
        );
        let b = Snapshot::from_read(
            plan,
            ReadResult {
                entries: vec![e(1, 1), e(2, 5), e(4, 4)],
                ..Default::default()
            },
            1,
        );
        let d = diff(&a, &b);
        let kinds: Vec<(u32, &str)> = d.iter().map(|c| (c.key, c.change)).collect();
        assert_eq!(kinds, vec![(2, "changed"), (3, "removed"), (4, "added")]);
        assert!(diff(&a, &a).is_empty());
    }
}
