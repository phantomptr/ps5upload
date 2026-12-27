//! Add-on service IDs in a PS4 `param.sfo` that crash the PS5's system software (#1382).
//!
//! A PS4 game or update can name up to seven of them (`SERVICE_ID_ADDCONT_ADD_1` to `_7`), each
//! empty or like `EP0002-CUSA14876_00`. Some packages have a line break and two spaces there. A
//! PS4 ignores that. A PS5 looks at every installed title about 3 minutes after it starts, cuts 7
//! characters off the front of each ID that isn't empty and then 3 off the end, and its shell
//! goes down on one too short for that, whichever game runs. Reported by several people for
//! different games, once with a damaged drive after the forced power-off; not reproduced by us.

const KEY: &[u8] = b"SERVICE_ID_ADDCONT_ADD_";
/// Characters the PS5 cuts off: 7 in front, 3 at the end. A shorter ID crashes it.
const SHORTEST: usize = 7 + 3;

/// One short ID: its field's name, its row in the index and its slot in the file.
struct Bad {
    name: String,
    row: usize,
    start: usize,
    end: usize,
}

fn le32(b: &[u8], at: usize) -> Option<usize> {
    let v = b.get(at..at.checked_add(4)?)?;
    Some(u32::from_le_bytes(v.try_into().ok()?) as usize)
}

fn find(sfo: &[u8]) -> Vec<Bad> {
    let mut out = Vec::new();
    if sfo.get(..4) != Some(b"\0PSF".as_slice()) {
        return out;
    }
    let (Some(keys), Some(values), Some(count)) = (le32(sfo, 8), le32(sfo, 12), le32(sfo, 16))
    else {
        return out;
    };
    for i in 0..count.min(crate::MAX_SFO_ENTRIES) {
        let row = 0x14 + i * 0x10;
        let bad = (|| {
            let head = sfo.get(row..row + 4)?;
            let key_at = keys.checked_add(usize::from(u16::from_le_bytes([head[0], head[1]])))?;
            let key = sfo.get(key_at..)?.split(|b| *b == 0).next()?;
            // Text only: a number has another format.
            if !key.starts_with(KEY) || !matches!(head[2..4], [0x04, 0x02] | [0x04, 0x00]) {
                return None;
            }
            let len = le32(sfo, row + 4)?;
            let slot = le32(sfo, row + 8)?.max(len);
            let start = values.checked_add(le32(sfo, row + 12)?)?;
            let text = sfo.get(start..start.checked_add(len)?)?;
            let chars = text.iter().position(|b| *b == 0).unwrap_or(len);
            (1..SHORTEST).contains(&chars).then(|| Bad {
                name: String::from_utf8_lossy(key).into_owned(),
                row,
                start,
                end: start.saturating_add(slot).min(sfo.len()),
            })
        })();
        out.extend(bad);
    }
    out
}

/// The fields of a `param.sfo` whose add-on ID crashes a PS5. Empty for a sound one, and for
/// bytes that are no `param.sfo`.
pub fn short_ones(sfo: &[u8]) -> Vec<String> {
    find(sfo).into_iter().map(|b| b.name).collect()
}

/// `sfo` with those IDs made empty, in place: same layout, same length, nothing else touched.
pub fn without_short_ones(mut sfo: Vec<u8>) -> Vec<u8> {
    for b in find(&sfo) {
        sfo[b.start..b.end].fill(0);
        sfo[b.row + 4..b.row + 8].copy_from_slice(&1u32.to_le_bytes());
    }
    sfo
}

/// What to say about a package with such fields; `None` without any.
pub fn warning(fields: &[String]) -> Option<String> {
    (!fields.is_empty()).then(|| {
        format!(
            "Damaged add-on IDs in param.sfo ({}). Once such a package is installed, a PS5 can \
             crash about 3 minutes after every start, whichever game runs. Use another copy",
            fields.join(", ")
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `param.sfo` of text values, each in a slot of 20 bytes and filled up with 0xEE after
    /// its NUL, so a slot that isn't cleared shows.
    fn sfo(fields: &[(&str, &[u8])]) -> Vec<u8> {
        let (mut rows, mut keys, mut values) = (Vec::new(), Vec::new(), Vec::new());
        for (key, value) in fields {
            rows.extend_from_slice(&(keys.len() as u16).to_le_bytes());
            rows.extend_from_slice(&0x0204u16.to_le_bytes());
            rows.extend_from_slice(&(value.len() as u32 + 1).to_le_bytes());
            rows.extend_from_slice(&20u32.to_le_bytes());
            rows.extend_from_slice(&(values.len() as u32).to_le_bytes());
            keys.extend_from_slice(key.as_bytes());
            keys.push(0);
            let mut slot = value.to_vec();
            slot.push(0);
            slot.resize(20, 0xEE);
            values.extend_from_slice(&slot);
        }
        let keys_at = 0x14 + rows.len() as u32;
        let mut out = b"\0PSF\x01\x01\0\0".to_vec();
        out.extend_from_slice(&keys_at.to_le_bytes());
        out.extend_from_slice(&(keys_at + keys.len() as u32).to_le_bytes());
        out.extend_from_slice(&(fields.len() as u32).to_le_bytes());
        out.extend_from_slice(&rows);
        out.extend_from_slice(&keys);
        out.extend_from_slice(&values);
        out
    }

    const BREAK: &[u8] = b"\r\n  ";

    #[test]
    fn only_ids_too_short_to_cut_are_named() {
        let s = sfo(&[
            ("CATEGORY", b"gp"),
            ("SERVICE_ID_ADDCONT_ADD_1", b"EP0002-CUSA14876_00"),
            ("SERVICE_ID_ADDCONT_ADD_2", BREAK),
            ("SERVICE_ID_ADDCONT_ADD_3", b""),
            ("SERVICE_ID_ADDCONT_ADD_4", b"123456789"),
            ("SERVICE_ID_ADDCONT_ADD_5", b"1234567890"),
        ]);
        assert_eq!(
            short_ones(&s),
            ["SERVICE_ID_ADDCONT_ADD_2", "SERVICE_ID_ADDCONT_ADD_4"]
        );
        let why = warning(&short_ones(&s)).unwrap();
        assert!(why.contains("SERVICE_ID_ADDCONT_ADD_2"), "{why}");
        assert_eq!(warning(&[]), None);
    }

    #[test]
    fn they_are_made_empty_and_the_rest_stays() {
        let id = b"EP0002-CUSA14876_00".as_slice();
        let s = sfo(&[
            ("SERVICE_ID_ADDCONT_ADD_1", BREAK),
            ("SERVICE_ID_ADDCONT_ADD_2", id),
            ("TITLE", b"Racer"),
        ]);
        let fixed = without_short_ones(s.clone());
        assert_eq!(fixed.len(), s.len());
        assert!(short_ones(&fixed).is_empty());
        let texts = |b: &[u8]| -> Vec<(String, crate::SfoValue)> { crate::sfo_params(b).unwrap() };
        let (was, now) = (texts(&s), texts(&fixed));
        assert_eq!(now[1..], was[1..]);
        assert_eq!(now[0].1, crate::SfoValue::Text(String::new()));
        // The whole slot is cleared, not only the text.
        let slot = fixed.len() - 60;
        assert_eq!(fixed[slot..slot + 20], [0u8; 20]);
        assert_eq!(without_short_ones(fixed.clone()), fixed);
    }

    #[test]
    fn damaged_files_are_left_alone() {
        let good = sfo(&[("SERVICE_ID_ADDCONT_ADD_1", BREAK)]);
        for cut in 0..good.len() {
            let part = good[..cut].to_vec();
            let n = short_ones(&part).len();
            assert!(n <= 1);
            assert_eq!(without_short_ones(part).len(), cut);
        }
        let mut wild = good.clone();
        wild[0x14 + 8..0x14 + 16].fill(0xFF);
        assert_eq!(without_short_ones(wild.clone()), wild);
        assert!(short_ones(b"not a psf").is_empty());
    }
}
