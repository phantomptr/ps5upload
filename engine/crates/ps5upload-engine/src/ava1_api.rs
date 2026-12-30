//! This engine's AVA1 identity: one key pair in `<data dir>/ava/identity` (SPEC.md §5).
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::{ConnectInfo, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;

pub fn identity() -> Option<Arc<ava1::keys::Identity>> {
    // Only a success is cached: a transient failure (data dir not there yet) retries next call.
    static ID: Mutex<Option<Arc<ava1::keys::Identity>>> = Mutex::new(None);
    let mut slot = ID.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        let path = ps5upload_core::state_dir::state_dir()?
            .join("ava")
            .join("identity");
        match ava1::keys::Identity::load_or_create(&path) {
            Ok(i) => *slot = Some(Arc::new(i)),
            Err(e) => {
                crate::log_warn!("ava1: no identity at {}: {e}", path.display());
                return None;
            }
        }
    }
    slot.clone()
}

/// The launch tokens this engine issued (SPEC.md §5.2), in `<data dir>/ava/launch_tokens`.
/// Every stamp takes a fresh one, so a helper this engine launched pairs with no code.
pub fn launch_tokens() -> Option<ava1::launch::LaunchTokens> {
    let path = ps5upload_core::state_dir::state_dir()?
        .join("ava")
        .join("launch_tokens");
    Some(ava1::launch::LaunchTokens::at(&path))
}

/// SPEC.md §14.3: removes the AVA1 job directories (`ava/jobs`, `ava/send`) idle for more than
/// seven days, except those of jobs running in this engine. Blocking file I/O.
pub fn sweep_journals() {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let n = ps5upload_ava1::pool().gc_journals(now, ps5upload_ava1::JOURNAL_MAX_AGE_S);
    if n > 0 {
        crate::log_info!("ava1: removed {n} expired job director(ies)");
    }
}

/// Runs `run` once now and then every `period`, each time on a blocking thread so the sweep's
/// file I/O never occupies the async runtime. A panic in one run does not end the schedule.
pub(crate) fn spawn_periodic(
    period: std::time::Duration,
    run: impl Fn() + Send + Sync + 'static,
) -> tokio::task::JoinHandle<()> {
    let run = Arc::new(run);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(period);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await; // the first tick is immediate: the sweep at start
            let r = run.clone();
            let _ = tokio::task::spawn_blocking(move || r()).await;
        }
    })
}

/// The engine's journal sweep: at startup, then once a day (SPEC.md §14.3).
pub fn spawn_journal_gc() {
    spawn_periodic(ps5upload_ava1::JOURNAL_GC_EVERY, sweep_journals);
}

/// A token to stamp, or `None` (and a log line) when it could not be recorded — a token
/// this side did not keep would pair nothing, so the key alone is stamped instead.
fn fresh_token() -> Option<[u8; 16]> {
    match launch_tokens()?.issue() {
        Ok(t) => Some(t),
        Err(e) => {
            crate::log_warn!("ava1: launch token not recorded: {e}");
            None
        }
    }
}

/// The ps5upload helper with this engine's AVA1 key in its trust slot (SPEC.md §5.1), so
/// a console launched by this engine trusts it without pairing. Every engine-side send
/// of the helper goes through here. A helper that cannot be stamped (no identity, an
/// older build without a slot) is still returned and sent: the console then opens its
/// pairing window instead. The stamp also carries a fresh launch token (SPEC.md §5.2),
/// so the console proves to this engine that it is the helper it launched and no pairing
/// code is shown either way.
pub fn stamped_helper(elf: &[u8]) -> Vec<u8> {
    let key = identity().map(|i| i.public());
    let (bytes, outcome) = stamp_helper_with(elf, key.as_ref(), fresh_token);
    if let Err(why) = outcome {
        crate::log_warn!("ava1: {why}");
    }
    bytes
}

/// [`stamped_helper`] for a copy the console keeps and starts at every boot (an autoloader
/// folder, Payload Manager's storage): the key only, no launch token, which is good for one
/// launch. Deterministic, so a copy already holding it can be recognised by its hash.
pub fn stamped_stored_helper(elf: &[u8]) -> Vec<u8> {
    let key = identity().map(|i| i.public());
    let (bytes, outcome) = stamp_helper_with(elf, key.as_ref(), || None);
    if let Err(why) = outcome {
        crate::log_warn!("ava1: {why}");
    }
    bytes
}

/// The identity response. The token is a secret — it is what proves to this engine that a
/// console is the helper this engine launched — so it goes only to a loopback caller, and
/// only then is one minted at all. The API is loopback-guarded anyway, but an operator can
/// allow extra peers, and a browser on the LAN — or the Docker engine's page — has no
/// business holding it; that engine stamps server-side and keeps its tokens to itself.
///
/// Residual: a forwarder on this host (a reverse proxy, an `ssh -L` tunnel) makes a remote
/// caller look local. Every route behind the guard has the same property, and a token
/// alone pairs nothing — it also needs the handshake hash of a live session with us.
fn identity_body(
    public_key: &str,
    peer: std::net::IpAddr,
    mint: impl FnOnce() -> Option<[u8; 16]>,
) -> serde_json::Value {
    let mut body = serde_json::json!({ "public_key": public_key });
    if peer.is_loopback() {
        if let Some(t) = mint() {
            body["launch_token"] = ava1::hex::encode(&t).into();
        }
    }
    body
}

fn stamp_helper_with(
    elf: &[u8],
    key: Option<&[u8; 32]>,
    token: impl FnOnce() -> Option<[u8; 16]>,
) -> (Vec<u8>, Result<(), String>) {
    let mut bytes = elf.to_vec();
    let outcome = ava1::trust::stamp_program(&mut bytes, key, token);
    (bytes, outcome)
}

/// `GET /api/ava1/identity` — the public key an app stamps into the helper ELF, and a
/// fresh launch token to go with it (SPEC.md §5.2).
pub async fn identity_handler(ConnectInfo(peer): ConnectInfo<SocketAddr>) -> Response {
    match identity() {
        Some(i) => {
            let key = ava1::hex::encode(&i.public());
            Json(identity_body(&key, peer.ip(), fresh_token)).into_response()
        }
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(no_key_body(crate::state_io::data_folder_problem())),
        )
            .into_response(),
    }
}

/// What a caller is told when this engine has no key of its own: every pairing fails until its data
/// folder can be written, and the bare I/O error named neither the folder's owner nor a way out.
fn no_key_body(problem: Option<crate::state_io::DataFolderProblem>) -> serde_json::Value {
    let error = problem.as_ref().map_or_else(
        || "no pairing key: the engine has no data folder (set PS5UPLOAD_DATA_DIR)".to_string(),
        |p| p.message(),
    );
    serde_json::json!({
        "state": "none", "error": error, "code": "data_folder", "data_folder": problem,
    })
}

/// [`no_key_body`] as the answer to a pairing request, when there is no key.
fn no_key_answer() -> Option<Response> {
    (!ps5upload_ava1::pool().has_identity()).then(|| {
        let body = no_key_body(crate::state_io::data_folder_problem());
        (StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response()
    })
}

/// The pairing dialog's view of a console, as the JSON the client keys on:
/// `state` is `none` (nothing in progress), `code` (the user types the code the console's
/// screen shows; `console_name` is what the console calls itself; the engine's own copy of
/// the code is never sent: the code is the console's secret, SPEC.md §5.5), `wrong_code`
/// (what was typed was not the console's; a new code is on its screen), `accepted` (paired),
/// `closed` (the console's pairing window is shut) or `wrong_console` (a different console
/// answers at this address than the one pinned). A transport failure is a 502.
fn pairing_body(
    r: Result<ps5upload_ava1::Pairing, ava1::Ava1Error>,
) -> (StatusCode, serde_json::Value) {
    use ps5upload_ava1::Pairing;
    match r {
        Ok(Pairing::Paired) => (StatusCode::OK, serde_json::json!({ "state": "accepted" })),
        Ok(Pairing::Closed) => (StatusCode::OK, serde_json::json!({ "state": "closed" })),
        Ok(Pairing::Blocked) => (StatusCode::OK, serde_json::json!({ "state": "blocked" })),
        Ok(Pairing::WrongConsole) => (
            StatusCode::OK,
            serde_json::json!({ "state": "wrong_console" }),
        ),
        Ok(Pairing::WrongCode { peer_name }) => (
            StatusCode::OK,
            serde_json::json!({ "state": "wrong_code", "console_name": peer_name }),
        ),
        Ok(Pairing::Code { peer_name }) => (
            StatusCode::OK,
            serde_json::json!({ "state": "code", "console_name": peer_name }),
        ),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            serde_json::json!({ "state": "none", "error": e.to_string() }),
        ),
    }
}

#[derive(serde::Deserialize)]
pub struct PairingQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

/// `GET /api/ava1/pairing?addr=` — read-only: what is already known (`accepted` for a live
/// session, `code` while a handshake is pending, `none` otherwise). It never opens a
/// handshake, so a headerless or prefetching request cannot make a console show a code.
pub async fn pairing_handler(
    State(state): State<crate::AppState>,
    Query(q): Query<PairingQuery>,
) -> Response {
    let addr = q
        .addr
        .unwrap_or_else(|| crate::default_console_for(&state.default_ps5_addr));
    let known = ps5upload_ava1::pool().peek_pairing(&addr).await;
    let (code, body) = match known {
        Some(p) => pairing_body(Ok(p)),
        None => (StatusCode::OK, serde_json::json!({ "state": "none" })),
    };
    (code, Json(body)).into_response()
}

/// `POST /api/ava1/pairing/start` `{addr}` — starts (or re-reads) the pairing handshake with
/// the console: the console shows its code, the user types it. The handshake is held until
/// confirmed, so asking twice shows one code.
pub async fn pairing_start_handler(
    State(_state): State<crate::AppState>,
    Json(req): Json<PairingAddr>,
) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    if let Some(answer) = no_key_answer() {
        return answer;
    }
    let (code, body) = pairing_body(ps5upload_ava1::pool().pairing_status(&addr).await);
    (code, Json(body)).into_response()
}

#[derive(serde::Deserialize)]
pub struct PairingConfirm {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The six digits typed from the console's screen: a string (leading zeros) or a number.
    code: Option<serde_json::Value>,
}

/// The typed code: exactly six decimal digits.
fn typed_code(v: &Option<serde_json::Value>) -> Option<u32> {
    let text = match v.as_ref()? {
        serde_json::Value::String(s) => s.trim().to_string(),
        serde_json::Value::Number(n) => format!("{:06}", n.as_u64()?),
        _ => return None,
    };
    (text.len() == 6 && text.bytes().all(|b| b.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

/// `POST /api/ava1/pairing/confirm` `{addr, code}` — the user typed the code the console
/// shows (passkey entry, SPEC.md §5.5). The console checks it; a wrong one answers
/// `wrong_code` with a new handshake pending, and five of them close the console's window
/// (`closed`: the dialog then explains how to reopen it). A code that is not six digits is a 400.
pub async fn pairing_confirm_handler(Json(req): Json<PairingConfirm>) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr.clone()) else {
        return crate::missing_console_addr();
    };
    let Some(typed) = typed_code(&req.code) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "state": "none", "error": "the code is the 6 digits shown on the PS5" })),
        )
            .into_response();
    };
    let r = ps5upload_ava1::pool().confirm_or_status(&addr, typed).await;
    let (code, body) = pairing_body(r);
    (code, Json(body)).into_response()
}

#[derive(serde::Deserialize)]
pub struct PairingAddr {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

/// `POST /api/ava1/pairing/cancel` `{addr}` — the dialog was dismissed: closes the pending
/// handshake so it stops holding one of the console's two unconfirmed places.
pub async fn pairing_cancel_handler(
    State(_state): State<crate::AppState>,
    Json(req): Json<PairingAddr>,
) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    let had = ps5upload_ava1::pool().cancel_pairing(&addr).await;
    Json(serde_json::json!({ "ok": true, "was_pending": had })).into_response()
}

/// `POST /api/ava1/pairing/allow` `{addr}` — from a device that is paired, open the console's
/// pairing window for five minutes (`pairing.open`, SPEC.md §5 item 6) so another device can
/// pair with a code. The console opens its window by itself only while nothing is paired, so
/// without this a second device (a web UI on a server whose identity was lost, a new phone)
/// was refused until the helper restarted.
pub async fn pairing_allow_handler(
    State(_state): State<crate::AppState>,
    Json(req): Json<PairingAddr>,
) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    let opened = match ps5upload_ava1::pool().session(&addr).await {
        Ok(session) => session.open_pairing(300).await.map_err(|e| e.to_string()),
        Err(e) => Err(e.to_string()),
    };
    match opened {
        Ok(()) => Json(serde_json::json!({ "ok": true, "seconds": 300 })).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "ok": false, "error": e })),
        )
            .into_response(),
    }
}

/// `GET /api/ava1/console?addr=` — who answers at this address: the console's AVA1 key (hex,
/// its identity at every address) and the name it gives. Read from the first two handshake
/// messages only (`peek_console`): the console never admits, pairs or lists this device for it,
/// shows no code, and nothing is pinned. An invite carries the key, and Add a PS5 tells by it
/// that what the home and Tailscale scans found is one console. 502 when nothing answers.
pub async fn console_handler(Query(q): Query<PairingQuery>) -> Response {
    let Some(addr) = crate::required_console_addr(q.addr) else {
        return crate::missing_console_addr();
    };
    let dial = ps5upload_core::route::dial_str(
        &ps5upload_ava1::pool::ava1_addr(&addr),
        ps5upload_ava1::gen::DEFAULT_PORT,
    );
    let peeked = ps5upload_ava1::pool()
        .peek_console(&dial, std::time::Duration::from_millis(3000))
        .await;
    let (code, body) = console_body(peeked.map(|p| (p.key, p.name)).map_err(|e| e.to_string()));
    (code, Json(body)).into_response()
}

/// [`console_handler`]'s answer, from what the peek found.
fn console_body(r: Result<([u8; 32], String), String>) -> (StatusCode, serde_json::Value) {
    match r {
        Ok((key, name)) => (
            StatusCode::OK,
            serde_json::json!({ "key": ava1::hex::encode(&key), "name": name }),
        ),
        Err(e) => (StatusCode::BAD_GATEWAY, serde_json::json!({ "error": e })),
    }
}

/// `POST /api/ava1/pairing/forget` `{addr}` — "forget the old console": removes the key
/// pinned for this address so a different PS5 there can be paired.
pub async fn pairing_forget_handler(
    State(_state): State<crate::AppState>,
    Json(req): Json<PairingAddr>,
) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    let had = ps5upload_ava1::pool().forget_console_key(&addr).await;
    Json(serde_json::json!({ "ok": true, "was_pinned": had })).into_response()
}

#[derive(serde::Deserialize)]
pub struct SameConsoleReq {
    old: Option<String>,
    new: Option<String>,
    /// What the console at `new` said its id is (`host_id` in `POST /api/discover`).
    #[serde(default)]
    host_id: Option<String>,
}

/// Whether two discovery ids name one console; None when either is not known.
fn same_host_id(known: Option<&str>, said: Option<&str>) -> Option<bool> {
    let (known, said) = (known?.trim(), said?.trim());
    (!known.is_empty() && !said.is_empty()).then(|| known.eq_ignore_ascii_case(said))
}

/// `POST /api/ava1/same-console` `{old, new, host_id?}` — is the console answering at `new` the
/// one paired at `old`? `{"result": "same" | "different" | "unknown"}`. The app asks after the
/// saved address stops answering and a scan finds a PS5 elsewhere (a DHCP change), and only
/// offers to switch on `same`. With `host_id` (what the console at `new` said in discovery) the
/// answer needs no helper there: it is compared with the id `old` had when this engine last sent
/// it a helper.
pub async fn same_console_handler(
    State(_state): State<crate::AppState>,
    Json(req): Json<SameConsoleReq>,
) -> Response {
    let (Some(old), Some(new)) = (
        crate::required_console_addr(req.old),
        crate::required_console_addr(req.new),
    ) else {
        return crate::missing_console_addr();
    };
    if let Some(same) = same_host_id(
        crate::helper_send::book_of(&old).host_id.as_deref(),
        req.host_id.as_deref(),
    ) {
        let result = if same { "same" } else { "different" };
        return Json(serde_json::json!({ "ok": true, "result": result })).into_response();
    }
    let result = match ps5upload_ava1::pool().same_console(&old, &new).await {
        ps5upload_ava1::ConsoleMatch::Same => "same",
        ps5upload_ava1::ConsoleMatch::Different => "different",
        ps5upload_ava1::ConsoleMatch::Unknown => "unknown",
    };
    Json(serde_json::json!({ "ok": true, "result": result })).into_response()
}

#[cfg(test)]
mod tests {
    use ps5upload_ava1::Pairing;

    /// A console with no helper on it is recognised only by an exact id, never by a missing one.
    #[test]
    fn a_console_is_the_same_only_when_both_ids_say_so() {
        use super::same_host_id;
        assert_eq!(
            same_host_id(Some("A0B1C2D3E4F5"), Some("a0b1c2d3e4f5")),
            Some(true)
        );
        assert_eq!(
            same_host_id(Some("A0B1C2D3E4F5"), Some("A0B1C2D3E4F6")),
            Some(false)
        );
        for (known, said) in [
            (None, Some("A0B1C2D3E4F5")),
            (Some("A0B1C2D3E4F5"), None),
            (Some(""), Some("")),
        ] {
            assert_eq!(same_host_id(known, said), None);
        }
    }

    #[test]
    fn without_a_key_a_pairing_says_why_and_what_to_do() {
        let b = super::no_key_body(None);
        assert_eq!(b["code"], "data_folder");
        assert_eq!(b["state"], "none");
        assert!(b["error"].as_str().unwrap().contains("PS5UPLOAD_DATA_DIR"));
    }

    #[test]
    fn the_pairing_body_names_the_state_and_pads_the_code() {
        let (st, b) = super::pairing_body(Ok(Pairing::Code {
            peer_name: "PS5-Pro".into(),
        }));
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(b["state"], "code");
        assert!(
            b.get("code").is_none(),
            "the code is on the console's screen only"
        );
        assert_eq!(b["console_name"], "PS5-Pro");
        assert_eq!(
            super::pairing_body(Ok(Pairing::Paired)).1["state"],
            "accepted"
        );
        assert_eq!(
            super::pairing_body(Ok(Pairing::Closed)).1["state"],
            "closed"
        );
        assert_eq!(
            super::pairing_body(Ok(Pairing::WrongConsole)).1["state"],
            "wrong_console"
        );
        let w = super::pairing_body(Ok(Pairing::WrongCode {
            peer_name: "PS5".into(),
        }))
        .1;
        assert_eq!(
            (w["state"].as_str(), w["console_name"].as_str()),
            (Some("wrong_code"), Some("PS5"))
        );
    }

    #[test]
    fn the_console_body_is_its_key_in_hex_or_a_bad_gateway() {
        let mut key = [0u8; 32];
        key[0] = 0xab;
        key[31] = 0x01;
        let (st, b) = super::console_body(Ok((key, "PS5".into())));
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(b["name"], "PS5");
        let hex = b["key"].as_str().unwrap();
        assert_eq!(hex.len(), 64);
        assert!(hex.starts_with("ab") && hex.ends_with("01"));
        let (st, b) = super::console_body(Err("timed out".into()));
        assert_eq!(st, axum::http::StatusCode::BAD_GATEWAY);
        assert_eq!(b["error"], "timed out");
        assert!(b.get("key").is_none());
    }

    #[test]
    fn the_typed_code_is_six_digits_with_leading_zeros() {
        use serde_json::json;
        let t = |v: serde_json::Value| super::typed_code(&Some(v));
        assert_eq!(t(json!("004821")), Some(4821));
        assert_eq!(t(json!(4821)), Some(4821));
        assert_eq!(t(json!(" 123456 ")), Some(123456));
        for bad in [
            json!("12345"),
            json!("1234567"),
            json!("12a456"),
            json!(null),
            json!(-5),
            json!(""),
        ] {
            assert_eq!(t(bad.clone()), None, "{bad}");
        }
        assert_eq!(super::typed_code(&None), None);
        let (st, b) = super::pairing_body(Err(ava1::Ava1Error::Timeout));
        assert_eq!(st, axum::http::StatusCode::BAD_GATEWAY);
        assert_eq!(b["state"], "none");
        assert!(b["error"].is_string());
    }
    #[test]
    fn the_helper_is_stamped_with_the_given_key_and_sent_regardless() {
        let mut elf = vec![0x11u8; 4096];
        elf[1000..1064].fill(0);
        elf[1000..1009].copy_from_slice(ava1::trust::MAGIC);
        let (stamped, outcome) = super::stamp_helper_with(&elf, Some(&[9; 32]), || None);
        assert!(outcome.is_ok());
        assert_eq!(ava1::trust::read(&stamped), Some([9; 32]));
        assert_eq!(
            ava1::trust::read(&elf),
            None,
            "the bundled image is not modified"
        );
        // No identity, or an image without a slot: unchanged bytes and a reason to log.
        let (same, outcome) = super::stamp_helper_with(&elf, None, || Some([4; 16]));
        assert!(outcome.is_err() && same == elf);
        let old_build = vec![0x22u8; 512];
        let (same, outcome) =
            super::stamp_helper_with(&old_build, Some(&[9; 32]), || Some([4; 16]));
        assert!(outcome.is_err() && same == old_build);
    }

    #[test]
    fn a_stamp_carries_the_token_that_was_minted_for_it() {
        let mut elf = vec![0x11u8; 4096];
        elf[1000..1064].fill(0);
        elf[1000..1009].copy_from_slice(ava1::trust::MAGIC);
        let (stamped, outcome) =
            super::stamp_helper_with(&elf, Some(&[9; 32]), || Some([0xa5; 16]));
        assert!(outcome.is_ok());
        assert_eq!(
            (
                ava1::trust::read(&stamped),
                ava1::trust::read_token(&stamped)
            ),
            (Some([9; 32]), Some([0xa5; 16]))
        );
        // A token that could not be minted stamps the key alone: the pairing window is
        // the fallback, never a broken slot.
        let (key_only, _) = super::stamp_helper_with(&elf, Some(&[9; 32]), || None);
        assert_eq!(ava1::trust::read_token(&key_only), None);
    }

    #[test]
    fn a_launch_token_is_issued_to_a_local_caller_and_to_nobody_else() {
        let minted = std::cell::Cell::new(0u32);
        let mint = || {
            minted.set(minted.get() + 1);
            Some([7u8; 16])
        };
        let local = super::identity_body(
            "aabb",
            std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            mint,
        );
        assert_eq!(local["public_key"], "aabb");
        assert_eq!(
            local["launch_token"].as_str(),
            Some(ava1::hex::encode(&[7u8; 16]).as_str())
        );
        assert_eq!(minted.get(), 1);
        let remote = super::identity_body("aabb", "192.168.1.5".parse().unwrap(), mint);
        assert_eq!(remote["public_key"], "aabb");
        assert!(
            remote.get("launch_token").is_none(),
            "a caller the engine does not count as local never sees the token: {remote}"
        );
        assert_eq!(minted.get(), 1, "and none is minted for it either");
    }

    #[test]
    fn the_identity_is_stable_and_lives_in_the_data_dir() {
        let a = super::identity();
        let b = super::identity();
        if let (Some(a), Some(b)) = (a, b) {
            assert_eq!(a.public(), b.public());
        }
    }

    #[tokio::test]
    async fn the_journal_sweep_runs_at_start_and_then_on_every_period() {
        let n = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let n2 = n.clone();
        let h = super::spawn_periodic(std::time::Duration::from_millis(20), move || {
            n2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while n.load(std::sync::atomic::Ordering::SeqCst) < 3 {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the sweep ran at start and repeated");
        h.abort();
    }

    #[test]
    fn the_sweep_is_daily_and_expires_after_seven_days() {
        assert_eq!(ps5upload_ava1::JOURNAL_GC_EVERY.as_secs(), 86_400);
        assert_eq!(ps5upload_ava1::JOURNAL_MAX_AGE_S, 7 * 86_400);
    }
}
