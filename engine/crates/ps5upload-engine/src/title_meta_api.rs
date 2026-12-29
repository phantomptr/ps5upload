//! `POST /api/title-meta/fetch {url}` -> `{html}`: a game's public title page, for the web UI's
//! game names and covers. The desktop app fetches the same page through its own shell (a page
//! cannot read another site itself); the web UI asks the engine.
//!
//! Only a title page on the two title sites is fetched (`https://<site>/<Game ID>`), never a
//! redirect, and at most 1 MiB, so the route cannot be turned into a way to reach other hosts.
//!
//! Without internet, only one request in a while waits for a site ([`ps5upload_core::internet`]):
//! the others are answered 503 at once, with the seconds until it is worth asking again.

use std::time::Duration;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::internet::{self, CallError, NoAnswer, Sites};
use serde::Deserialize;

use crate::json_err;

const ALLOWED_HOSTS: &[&str] = &["prosperopatches.com", "orbispatches.com"];
const MAX_BODY_BYTES: u64 = 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Deserialize)]
pub(crate) struct FetchReq {
    url: String,
    /// The user asked for it: ask the site even if it gave no answer a moment ago.
    #[serde(default)]
    retry: bool,
}

/// What the web UI reads the wait from (client/src/lib/titleDetails.ts); the desktop command
/// (src-tauri commands/title_meta.rs) words it the same.
fn offline(no: &NoAnswer) -> (StatusCode, String) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        format!("title-meta offline for {} s: {no}", no.wait_secs()),
    )
}

/// A Game ID as the title sites name their pages: four capital letters and five digits.
fn is_game_id(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
}

/// The URL when it is a title page on one of the sites, else why not.
fn allowed(url: &str) -> Result<String, &'static str> {
    let rest = url.strip_prefix("https://").ok_or("https only")?;
    let (host, path) = rest.split_once('/').ok_or("not a title page")?;
    if !ALLOWED_HOSTS.contains(&host) {
        return Err("host not allowed");
    }
    if !is_game_id(path) {
        return Err("not a title page");
    }
    Ok(format!("https://{host}/{path}"))
}

/// The page's HTML, or `Err((status, why))`. A page the site does not have is an error, as the
/// desktop command answers it (the caller then remembers that the game has no page).
fn fetch_page(sites: &Sites, url: &str) -> Result<String, (StatusCode, String)> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(REQUEST_TIMEOUT))
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .into();
    let mut resp = sites
        .call(url, || {
            agent
                .get(url)
                .header(
                    "User-Agent",
                    concat!(
                        "ps5upload/",
                        env!("CARGO_PKG_VERSION"),
                        " (+https://github.com/phantomptr/ps5upload)"
                    ),
                )
                .header("Accept", "text/html,application/xhtml+xml")
                .call()
        })
        .map_err(|e| match e {
            CallError::NoAnswer(no) => offline(&no),
            CallError::Other(e) => (StatusCode::BAD_GATEWAY, format!("title-meta fetch: {e}")),
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err((
            StatusCode::BAD_GATEWAY,
            format!("title-meta http {}", status.as_u16()),
        ));
    }
    resp.body_mut()
        .with_config()
        .limit(MAX_BODY_BYTES)
        .read_to_string()
        .map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                format!("title-meta read body: {e}"),
            )
        })
}

/// `POST /api/title-meta/fetch {url, retry?}`: a game's page on a title site, answered as
/// `{html}`. The web UI's Game details read the game's name and cover from it. Only
/// `https://prosperopatches.com/<Game ID>` and `https://orbispatches.com/<Game ID>`; no
/// redirects; 1 MiB at most. A site that gave no answer is not asked for a few minutes: 503 at
/// once, unless `retry`.
pub(crate) async fn fetch_handler(Json(req): Json<FetchReq>) -> Response {
    let url = match allowed(req.url.trim()) {
        Ok(url) => url,
        Err(why) => return json_err(StatusCode::BAD_REQUEST, why).into_response(),
    };
    if req.retry {
        internet::ask_again();
    }
    match tokio::task::spawn_blocking(move || fetch_page(internet::sites(), &url)).await {
        Ok(Ok(html)) => Json(serde_json::json!({ "html": html })).into_response(),
        Ok(Err((status, why))) => json_err(status, why).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_title_page_on_the_two_sites_is_fetched() {
        assert_eq!(
            allowed("https://prosperopatches.com/PPSA01285").as_deref(),
            Ok("https://prosperopatches.com/PPSA01285")
        );
        assert!(allowed("https://orbispatches.com/CUSA57609").is_ok());
        for bad in [
            "http://prosperopatches.com/PPSA01285",
            "https://example.com/PPSA01285",
            "https://prosperopatches.com.evil.example/PPSA01285",
            "https://evil.example/prosperopatches.com/PPSA01285",
            "https://user@prosperopatches.com/PPSA01285",
            "https://prosperopatches.com:8443/PPSA01285",
            "https://prosperopatches.com/",
            "https://prosperopatches.com/PPSA01285/../../x",
            "https://prosperopatches.com/PPSA01285?x=1",
            "https://prosperopatches.com/ppsa01285",
            "https://prosperopatches.com/PPSA1285",
            "https://127.0.0.1/PPSA01285",
        ] {
            assert!(allowed(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn game_ids_are_four_letters_and_five_digits() {
        assert!(is_game_id("PPSA01285"));
        assert!(is_game_id("CUSA00001"));
        assert!(!is_game_id("PPSA0128"));
        assert!(!is_game_id("PPSA012855"));
        assert!(!is_game_id("PPS101285"));
        assert!(!is_game_id("PPSAx1285"));
        // Multi-byte input of the right length must not panic on a slice boundary.
        assert!(!is_game_id("ééééa"));
        assert!(!is_game_id("aéééé"));
    }

    /// A site that gave no answer: the next page is refused at once, with the wait, in the words
    /// the web UI reads.
    #[test]
    fn a_site_that_gave_no_answer_is_not_waited_for_again() {
        let sites = Sites::default();
        let Ok(ask) = sites.ask("orbispatches.com") else {
            panic!("a new list pauses nothing")
        };
        ask.unanswered("no name");
        // Nothing here reaches the site: `call` refuses before the request is made.
        let (status, why) = fetch_page(&sites, "https://orbispatches.com/CUSA57609").unwrap_err();
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(
            why.starts_with("title-meta offline for 60 s: orbispatches.com"),
            "{why}"
        );
    }
}
