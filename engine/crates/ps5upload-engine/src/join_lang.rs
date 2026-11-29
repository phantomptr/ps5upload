//! GET /join/lang/{code}.json: the guest page's other languages (13.0.8). The page (join_page.html)
//! carries English only; a friend's phone in another language fetches its one small file from
//! beside the page (`…/join/lang/<code>.json`, client/src/join/langPreload.ts) instead of every
//! language arriving with the page. Public like the page (the loopback guard lets these names
//! through, lib.rs), served by the built-in hub at the same path too (builtin_hub.rs), and on the
//! website from site/join/lang/ (the same bytes: `site_copy_is_the_same`). Built with the page by
//! `npm run build:join` in client/.

use axum::{
    extract::Path,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
};

macro_rules! langs {
    ($($code:literal),* $(,)?) => {
        /// (file name, its texts by key).
        const FILES: &[(&str, &str)] = &[
            $((concat!($code, ".json"), include_str!(concat!("join_lang/", $code, ".json"))),)*
        ];
    };
}

langs!(
    "ar", "bn", "de", "es", "fa", "fr", "hi", "hu", "id", "it", "ja", "ko", "pl", "pt-BR", "ru",
    "th", "tr", "vi", "zh-CN", "zh-TW",
);

/// One of the files above by its name (`de.json`).
fn find(name: &str) -> Option<&'static str> {
    FILES.iter().find(|(n, _)| *n == name).map(|(_, t)| *t)
}

/// What the loopback guard lets through from another device: exactly these files' paths.
pub(crate) fn is_lang_path(path: &str) -> bool {
    path.strip_prefix("/join/lang/")
        .is_some_and(|name| find(name).is_some())
}

pub(crate) async fn file(Path(name): Path<String>) -> Response {
    match find(&name) {
        Some(texts) => (
            [
                (header::CONTENT_TYPE, "application/json; charset=utf-8"),
                // Asked again each time (a 304 when unchanged, web_pages.rs): it must match the page.
                (header::CACHE_CONTROL, "no-cache"),
            ],
            texts,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "no such language").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request, routing::get, Router};
    use tower::ServiceExt;

    fn dir(rel: &str) -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(rel)
    }

    async fn fetch(path: &str) -> (StatusCode, Vec<u8>) {
        let app = Router::new().route("/join/lang/{name}", get(file));
        let res = app
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = res.status();
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, body.to_vec())
    }

    #[tokio::test]
    async fn each_language_answers_as_texts_by_key() {
        for (name, _) in FILES {
            let (s, b) = fetch(&format!("/join/lang/{name}")).await;
            assert_eq!(s, StatusCode::OK, "{name}");
            let v: serde_json::Value = serde_json::from_slice(&b).unwrap();
            let o = v.as_object().unwrap();
            assert!(o.len() > 50, "{name}: {} texts", o.len());
            assert!(o.values().all(|t| t.is_string()), "{name}");
        }
        for path in [
            "/join/lang/en.json",
            "/join/lang/xx.json",
            "/join/lang/..%2Flib.rs",
        ] {
            assert_eq!(fetch(path).await.0, StatusCode::NOT_FOUND, "{path}");
        }
    }

    #[test]
    fn only_the_files_pass_the_guard() {
        assert!(is_lang_path("/join/lang/de.json"));
        assert!(is_lang_path("/join/lang/zh-TW.json"));
        for p in [
            "/join/lang/",
            "/join/lang/en.json",
            "/join/lang/de",
            "/join/lang/../../api/join/open",
            "/join/lang/de.json/x",
            "/join/x",
            "/api/join/lang/de.json",
        ] {
            assert!(!is_lang_path(p), "{p}");
        }
    }

    /// Every file the page's build wrote is served (a new language needs its line above), and the
    /// website's copy is the same bytes.
    #[test]
    fn built_files_are_all_listed_and_the_site_copy_is_the_same() {
        let mut built: Vec<String> = std::fs::read_dir(dir("src/join_lang"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".json"))
            .collect();
        built.sort();
        let mut listed: Vec<String> = FILES.iter().map(|(n, _)| n.to_string()).collect();
        listed.sort();
        assert_eq!(
            built, listed,
            "src/join_lang/ and FILES differ: add the language to langs!"
        );
        for (name, texts) in FILES {
            let site = std::fs::read_to_string(dir("../../../site/join/lang").join(name))
                .unwrap_or_default();
            assert!(
                site == *texts,
                "site/join/lang/{name} differs: npm run build:join in client/"
            );
        }
    }
}
