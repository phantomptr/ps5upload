//! What a download still has to make permanent on this computer once every byte has arrived.
//!
//! AVA1's receiver flushes the files one by one at the end, and with many small ones on a slow drive
//! that takes much longer than their last bytes: all of it has arrived, and nothing moves. The sink
//! notes here what came and what is flushed (`download::CheckedSink`), and the ticker shows it.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use ava1::manifest::Manifest;
use ava1::ranges::RangeSet;

use crate::gen;

/// The files of one download, between their first byte and their flush.
#[derive(Default)]
pub struct Arrivals(Mutex<State>);

#[derive(Default)]
struct State {
    /// Every file's size.
    sizes: HashMap<u32, u64>,
    /// Files with bytes still to come, and what of them is here.
    coming: HashMap<u32, RangeSet>,
    /// Files that are here whole and not permanent yet.
    unsaved: HashSet<u32>,
    /// Since when nothing is to come any more, and the most that was unsaved from then on.
    all_here: Option<Instant>,
    most: usize,
}

/// Every byte is here, and files are still being made permanent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Saving {
    pub since: Duration,
    pub left: usize,
    pub total: usize,
}

impl State {
    fn look(&mut self) {
        if !self.coming.is_empty() {
            self.all_here = None;
            self.most = 0;
            return;
        }
        self.all_here.get_or_insert_with(Instant::now);
        self.most = self.most.max(self.unsaved.len());
    }

    fn here(&mut self, id: u32) {
        self.coming.remove(&id);
        self.unsaved.insert(id);
        self.look();
    }
}

impl Arrivals {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Nothing is known: a new connection, before its list of files.
    pub(crate) fn clear(&self) {
        *self.state() = State::default();
    }

    pub(crate) fn start(&self, m: &Manifest) {
        let mut s = self.state();
        *s = State::default();
        for (id, e) in (0u32..).zip(&m.entries) {
            if e.kind == gen::ENTRY_FILE {
                s.sizes.insert(id, e.size);
                s.coming.insert(id, RangeSet::new());
            }
        }
        s.look();
    }

    /// What an earlier connection left on the drive.
    pub(crate) fn had(&self, done: &BTreeSet<u32>, partial: &BTreeMap<u32, RangeSet>) {
        let mut s = self.state();
        for id in done {
            s.coming.remove(id);
        }
        for (id, ranges) in partial {
            if s.sizes.get(id).is_some_and(|size| ranges.is_full(*size)) {
                s.here(*id);
            } else if let Some(r) = s.coming.get_mut(id) {
                *r = ranges.clone();
            }
        }
        s.look();
    }

    /// Bytes of a large file. One that was whole is being sent again (it did not match).
    pub(crate) fn wrote(&self, id: u32, off: u64, len: usize) {
        let mut s = self.state();
        let Some(&size) = s.sizes.get(&id) else {
            return;
        };
        s.unsaved.remove(&id);
        let r = s.coming.entry(id).or_default();
        r.insert(off, off + len as u64);
        if r.is_full(size) {
            s.here(id);
        } else {
            s.look();
        }
    }

    pub(crate) fn wrote_whole(&self, id: u32) {
        let mut s = self.state();
        if s.sizes.contains_key(&id) {
            s.here(id);
        }
    }

    /// These are permanent.
    pub(crate) fn saved<'a>(&self, ids: impl IntoIterator<Item = &'a u32>) {
        let mut s = self.state();
        for id in ids {
            s.unsaved.remove(id);
        }
    }

    pub(crate) fn saving(&self) -> Option<Saving> {
        let s = self.state();
        Some(Saving {
            since: s.all_here?.elapsed(),
            left: s.unsaved.len(),
            total: s.most,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ava1::manifest::Entry;

    fn list(sizes: &[u64]) -> Manifest {
        let file = |(i, size): (usize, &u64)| Entry {
            kind: gen::ENTRY_FILE,
            mode: 0o644,
            size: *size,
            mtime: 0,
            path: format!("f{i}"),
            root: None,
        };
        let mut entries: Vec<Entry> = sizes.iter().enumerate().map(file).collect();
        entries.push(Entry {
            kind: gen::ENTRY_DIR,
            path: "sub".into(),
            size: 0,
            ..entries[0].clone()
        });
        Manifest { entries }
    }

    fn figures(a: &Arrivals) -> Option<(usize, usize)> {
        a.saving().map(|s| (s.left, s.total))
    }

    #[test]
    fn files_are_counted_once_every_byte_is_here() {
        let a = Arrivals::default();
        assert_eq!(a.saving(), None, "nothing is known yet");
        a.start(&list(&[5, 5, 10, 0]));
        a.wrote_whole(3);
        a.wrote_whole(0);
        a.wrote_whole(1);
        a.saved(&[0]);
        a.wrote(2, 4, 6);
        assert_eq!(a.saving(), None, "four bytes are missing");
        a.wrote(2, 0, 4);
        assert_eq!(figures(&a), Some((3, 3)));
        a.saved(&[1, 3]);
        assert_eq!(figures(&a), Some((1, 3)));
        // The large one did not match and comes again.
        a.wrote(2, 0, 4);
        assert_eq!(a.saving(), None);
        a.wrote(2, 4, 6);
        assert_eq!(figures(&a), Some((1, 1)));
        a.saved(&[2]);
        assert_eq!(figures(&a), Some((0, 1)));
        a.clear();
        assert_eq!(a.saving(), None);
    }

    #[test]
    fn what_an_earlier_connection_left_does_not_come_again() {
        let a = Arrivals::default();
        a.start(&list(&[5, 10, 10]));
        let mut ranges = RangeSet::new();
        ranges.insert(0, 8);
        let mut full = RangeSet::new();
        full.insert(0, 10);
        a.had(
            &BTreeSet::from([0]),
            &BTreeMap::from([(1, ranges), (2, full)]),
        );
        assert_eq!(a.saving(), None);
        a.wrote(1, 8, 2);
        assert_eq!(figures(&a), Some((2, 2)), "the finished one is not counted");
    }
}
