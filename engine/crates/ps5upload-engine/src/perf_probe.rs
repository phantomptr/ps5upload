//! Measuring tools for the engine's benches (tests only): the heap the engine's own threads use
//! (a counting allocator) and the processor time they take, with the test's clients set apart.
//!
//! The benches (Play Rooms' fan-out to viewers: join_viewers_bench.rs and join_net/track_bench.rs)
//! run the engine and its guests in one process. The guests' side (a page reading its socket, a
//! browser decrypting its track) is not the engine's cost, so they run on a thread of their own
//! ([`client_runtime`]) that the allocator does not count and whose processor time is taken off
//! the process's ([`Window`]).

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering::Relaxed};
use std::time::Duration;

/// Allocations, bytes allocated, and bytes held now, by every thread but the clients'.
static ALLOCS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
static LIVE: AtomicI64 = AtomicI64::new(0);
/// Processor time of the clients' threads (ns), each adding its own as it goes.
static CLIENT_NS: AtomicU64 = AtomicU64::new(0);

thread_local! {
    /// A client's thread: not counted.
    static CLIENT: Cell<bool> = const { Cell::new(false) };
}

fn counted() -> bool {
    CLIENT.try_with(|c| !c.get()).unwrap_or(false)
}

/// The system's allocator, counted: every unit test runs on it (a few relaxed adds per
/// allocation).
pub(crate) struct Counting;

#[global_allocator]
static ALLOC: Counting = Counting;

fn note(more: usize, less: usize) {
    if counted() {
        if more > 0 {
            ALLOCS.fetch_add(1, Relaxed);
            BYTES.fetch_add(more as u64, Relaxed);
        }
        LIVE.fetch_add(more as i64 - less as i64, Relaxed);
    }
}

// SAFETY: every call goes to the system's allocator unchanged; the counting touches only atomics
// and a const thread-local (no allocation of its own).
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        note(l.size(), 0);
        unsafe { System.alloc(l) }
    }

    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        note(l.size(), 0);
        unsafe { System.alloc_zeroed(l) }
    }

    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        note(0, l.size());
        unsafe { System.dealloc(p, l) }
    }

    unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
        note(new, l.size());
        unsafe { System.realloc(p, l, new) }
    }
}

#[cfg(unix)]
#[repr(C)]
struct Timespec {
    sec: i64,
    nsec: std::ffi::c_long,
}

#[cfg(unix)]
unsafe extern "C" {
    fn clock_gettime(clock: i32, ts: *mut Timespec) -> i32;
}

/// A processor-time clock (ns): the process's or the calling thread's. None where there is none.
fn cpu_ns(thread: bool) -> Option<u64> {
    #[cfg(unix)]
    {
        // CLOCK_PROCESS_CPUTIME_ID and CLOCK_THREAD_CPUTIME_ID.
        let clock = match (cfg!(target_vendor = "apple"), thread) {
            (true, false) => 12,
            (true, true) => 16,
            (false, false) => 2,
            (false, true) => 3,
        };
        let mut ts = Timespec { sec: 0, nsec: 0 };
        // SAFETY: a plain call with a valid out-pointer.
        (unsafe { clock_gettime(clock, &mut ts) } == 0)
            .then(|| ts.sec as u64 * 1_000_000_000 + ts.nsec as u64)
    }
    #[cfg(not(unix))]
    {
        let _ = thread;
        None
    }
}

/// A runtime on a thread of its own for a bench's clients: not counted by the allocator, its
/// processor time kept apart. Dropped, the thread ends.
pub(crate) struct ClientRuntime {
    pub handle: tokio::runtime::Handle,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

pub(crate) fn client_runtime() -> ClientRuntime {
    let (htx, hrx) = std::sync::mpsc::channel();
    let (stop, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let thread = std::thread::spawn(move || {
        CLIENT.with(|c| c.set(true));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        htx.send(rt.handle().clone()).unwrap();
        // The thread's time is added as it goes, so that a window ending mid-run has it.
        rt.block_on(async move {
            let mut stop_rx = stop_rx;
            let mut last = cpu_ns(true).unwrap_or(0);
            loop {
                let stop = tokio::select! {
                    _ = &mut stop_rx => true,
                    _ = tokio::time::sleep(Duration::from_millis(20)) => false,
                };
                let now = cpu_ns(true).unwrap_or(0);
                CLIENT_NS.fetch_add(now.saturating_sub(last), Relaxed);
                last = now;
                if stop {
                    break;
                }
            }
        });
    });
    ClientRuntime {
        handle: hrx.recv().unwrap(),
        stop: Some(stop),
        thread: Some(thread),
    }
}

impl Drop for ClientRuntime {
    fn drop(&mut self) {
        if let Some(s) = self.stop.take() {
            let _ = s.send(());
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// What the engine's threads did between [`Window::start`] and [`Window::end`].
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Used {
    /// Processor time of the process less the clients' (None: no clock here).
    pub cpu: Option<Duration>,
    pub allocs: u64,
    pub bytes: u64,
}

pub(crate) struct Window {
    cpu: Option<u64>,
    client: u64,
    allocs: u64,
    bytes: u64,
}

impl Window {
    pub(crate) fn start() -> Window {
        Window {
            cpu: cpu_ns(false),
            client: CLIENT_NS.load(Relaxed),
            allocs: ALLOCS.load(Relaxed),
            bytes: BYTES.load(Relaxed),
        }
    }

    pub(crate) fn end(&self) -> Used {
        let client = CLIENT_NS.load(Relaxed).saturating_sub(self.client);
        Used {
            cpu: self
                .cpu
                .zip(cpu_ns(false))
                .map(|(a, b)| Duration::from_nanos(b.saturating_sub(a).saturating_sub(client))),
            allocs: ALLOCS.load(Relaxed) - self.allocs,
            bytes: BYTES.load(Relaxed) - self.bytes,
        }
    }
}

/// Heap held now by the engine's threads (bytes, since the process started).
pub(crate) fn live() -> i64 {
    LIVE.load(Relaxed)
}

/// p50, p99 and the largest of `v` (sorted here).
pub(crate) fn p50_99_max(v: &mut [Duration]) -> (Duration, Duration, Duration) {
    if v.is_empty() {
        return Default::default();
    }
    v.sort();
    let at = |p: f64| v[((v.len() - 1) as f64 * p).round() as usize];
    (at(0.5), at(0.99), v[v.len() - 1])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_counts_this_threads_heap_and_not_a_clients() {
        let w = Window::start();
        let v: Vec<u8> = Vec::with_capacity(1 << 20);
        let u = w.end();
        assert!(u.allocs >= 1 && u.bytes >= 1 << 20, "{u:?}");
        drop(v);
        let c = client_runtime();
        let w = Window::start();
        let (tx, rx) = std::sync::mpsc::channel();
        c.handle.spawn(async move {
            // Untouched, so never really taken from the system.
            let v: Vec<u8> = Vec::with_capacity(256 << 20);
            let _ = tx.send(v.capacity());
        });
        assert_eq!(rx.recv().unwrap(), 256 << 20);
        // Other tests run at once in this process: their heap is counted, the client's is not.
        assert!(w.end().bytes < 256 << 20);
    }
}
