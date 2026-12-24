//! A PS5 on its way into rest mode. It says "standby" at once, while its helper can go on answering
//! for some seconds, so a helper that answers is no proof that the console is awake. A PS4 Pro that was
//! given work in that time dropped off the network and needed its power button (PS4Upload,
//! 2026-12-23). So nothing starts by itself on a PS5 that says it rests, however well its helper still
//! answers: no automation, no item of the queue, no automatic backup. What a person starts is theirs.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How long after this engine sent a PS5 to rest its helper's answers count for nothing: where the
/// PS5's own word is lost on the way (Docker, a VPN), this is all there is to go by.
const AFTER_REST: Duration = Duration::from_secs(60);

fn sent() -> &'static Mutex<HashMap<String, Instant>> {
    static S: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    S.get_or_init(Mutex::default)
}

fn key(addr: &str) -> String {
    ps5upload_core::events::console_host(addr).to_ascii_lowercase()
}

/// This engine just sent the PS5 at `addr` to rest mode.
pub(crate) fn sent_to_rest(addr: &str) {
    let mut all = sent().lock().unwrap_or_else(|e| e.into_inner());
    all.retain(|_, t| t.elapsed() < AFTER_REST);
    all.insert(key(addr), Instant::now());
}

/// This engine wakes the PS5 at `addr`: its helper's word counts again.
pub(crate) fn woken(addr: &str) {
    sent()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key(addr));
}

/// Whether the PS5 at `addr` rests or is about to, whatever its helper says. Asks the console
/// itself (discovery, read-only) and waits up to a second: not on an async thread.
pub(crate) fn resting(addr: &str) -> bool {
    let just = {
        let all = sent().lock().unwrap_or_else(|e| e.into_inner());
        all.get(&key(addr))
            .is_some_and(|t| t.elapsed() < AFTER_REST)
    };
    // Tests have no PS5 to ask.
    if just || cfg!(test) {
        return just;
    }
    // No answer is no word either way: many networks drop it, and the helper does answer.
    ps5upload_core::ddp::probe(addr, Duration::from_secs(1))
        .is_ok_and(|s| s.code == ps5upload_core::ddp::CODE_STANDBY)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ps5_sent_to_rest_is_left_alone_until_it_is_woken() {
        assert!(!resting("192.0.2.77"));
        sent_to_rest("192.0.2.77:9120");
        assert!(resting("192.0.2.77"));
        assert!(!resting("192.0.2.78"));
        woken("192.0.2.77");
        assert!(!resting("192.0.2.77"));
    }
}
