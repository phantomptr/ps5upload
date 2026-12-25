//! The app itself in a browser, served by the engine: the Docker web UI image (engine/Dockerfile).
//!
//! `PS5UPLOAD_WEBUI_DIR` names a folder with the client build (`client/dist`). The engine is the
//! same program with and without it, so one build serves both images. By hand:
//!
//! ```sh
//! npm --prefix client run build:vite
//! PS5UPLOAD_WEBUI_DIR=client/dist cargo run -p ps5upload-engine
//! ```
//!
//! The folder is listed once, when it is first needed: a request can only name a file of that list,
//! never another place on the disk.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use axum::{
    extract::Request,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
};

/// The folder with the client build.
pub(crate) const DIR_ENV: &str = "PS5UPLOAD_WEBUI_DIR";

/// The files of a client build: the name in a URL (`assets/index-abc123.js`) and where it is.
#[derive(Debug, Default)]
pub(crate) struct WebUi {
    files: HashMap<String, PathBuf>,
}

/// The build named by `PS5UPLOAD_WEBUI_DIR`; `None` when there is none, and then the engine answers
/// `/` with its small dashboard. Read once.
pub(crate) fn served() -> Option<&'static WebUi> {
    static UI: OnceLock<Option<WebUi>> = OnceLock::new();
    UI.get_or_init(|| {
        let dir = PathBuf::from(std::env::var_os(DIR_ENV).filter(|d| !d.is_empty())?);
        match WebUi::load(&dir) {
            Ok(ui) => Some(ui),
            Err(e) => {
                crate::log_error!(
                    "no web UI: {DIR_ENV}={} is not the app's build ({e})",
                    dir.display()
                );
                None
            }
        }
    })
    .as_ref()
}

/// `assets/` names carry a hash of their content, so a copy never goes stale. Anything else
/// (`index.html` first of all) keeps its name across engine updates: ask each time.
fn cache_control_for(path: &str) -> &'static str {
    if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

/// A request path as the bundle names files: `my%20font.woff2` -> `my font.woff2`. A path that
/// does not decode to text stays as it came, and is simply not found.
fn decode_path(path: &str) -> std::borrow::Cow<'_, str> {
    if !path.contains('%') {
        return path.into();
    }
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%')
            .then(|| bytes.get(i + 1..i + 3))
            .flatten()
            .and_then(|h| std::str::from_utf8(h).ok())
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(b) => {
                out.push(b);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_or(path.into(), Into::into)
}

/// A missing file, not a page of the app: the client's routes have no extension. The SPA shell
/// with a 200 in place of a font or a script is what a browser then fails on.
fn looks_like_a_file(path: &str) -> bool {
    mime_guess::from_path(path).first().is_some()
}

impl WebUi {
    /// The build in `dir`. An error without an index.html: the folder is then not a build.
    pub(crate) fn load(dir: &Path) -> std::io::Result<WebUi> {
        let mut ui = WebUi::default();
        ui.list(dir, "")?;
        if ui.files.contains_key("index.html") {
            Ok(ui)
        } else {
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "no index.html in it",
            ))
        }
    }

    /// Real files and folders only: a link could lead out of the build.
    fn list(&mut self, dir: &Path, below: &str) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let name = format!("{below}{name}");
            let kind = entry.file_type()?;
            if kind.is_dir() {
                self.list(&entry.path(), &format!("{name}/"))?;
            } else if kind.is_file() {
                self.files.insert(name, entry.path());
            }
        }
        Ok(())
    }

    async fn read(&self, name: &str) -> Option<Vec<u8>> {
        tokio::fs::read(self.files.get(name)?).await.ok()
    }

    async fn asset(&self, path: &str) -> Option<Response> {
        let data = self.read(path).await?;
        let mime = mime_guess::from_path(path)
            .first_raw()
            .unwrap_or("application/octet-stream");
        Some(
            (
                [
                    (header::CONTENT_TYPE, mime),
                    (header::CACHE_CONTROL, cache_control_for(path)),
                ],
                data,
            )
                .into_response(),
        )
    }

    /// The app's page, told its prefix; the app's own router takes over from there.
    pub(crate) async fn index(&self) -> Response {
        match self.read("index.html").await {
            Some(index) => (
                [
                    (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                    (header::CACHE_CONTROL, cache_control_for("index.html")),
                ],
                crate::web_pages::page_shell(&index, crate::host_guard::base_path()),
            )
                .into_response(),
            // The folder went away while the engine runs: the API still works.
            None => (
                StatusCode::NOT_FOUND,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                "the web UI's files are gone: start the engine again",
            )
                .into_response(),
        }
    }

    /// The router's fallback: a file of the build, else the app's page (a deep link).
    pub(crate) async fn fallback(&self, req: Request) -> Response {
        let raw = req.uri().path();
        let decoded = decode_path(raw);
        let path = decoded.trim_start_matches('/');

        if path.is_empty() || path == "index.html" {
            return self.index().await;
        }

        // An API path no route serves is not a page: a client (or an older/newer one) asking for
        // a route this engine lacks must see a 404, not the page with status 200.
        if crate::api_errors::is_api_path(&format!("/{path}")) {
            return crate::api_errors::no_such_route(raw);
        }

        if let Some(r) = self.asset(path).await {
            return r;
        }

        if looks_like_a_file(path) {
            return (
                StatusCode::NOT_FOUND,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                format!("no such file: {path}"),
            )
                .into_response();
        }

        self.index().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashed_assets_are_kept_for_good_and_the_shell_is_asked_for_each_time() {
        assert_eq!(
            cache_control_for("assets/index-abc123.js"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(cache_control_for("index.html"), "no-cache");
        assert_eq!(cache_control_for("favicon.ico"), "no-cache");
    }

    #[test]
    fn a_path_is_decoded_as_the_bundle_names_files() {
        assert_eq!(
            decode_path("/assets/my%20font.woff2"),
            "/assets/my font.woff2"
        );
        assert_eq!(decode_path("/plain.js"), "/plain.js");
        // Not an escape, or not text: as it came, and simply not found.
        assert_eq!(decode_path("/100%.js"), "/100%.js");
        assert_eq!(decode_path("/a%zz.js"), "/a%zz.js");
        assert_eq!(decode_path("/a%ff.js"), "/a%ff.js");
    }

    /// A small build, and a file next to it that is not part of it.
    fn build() -> (PathBuf, WebUi) {
        let t = crate::test_tmp::temp_path(format!("ps5u-webui-{}", rand_name()));
        let dist = t.join("dist");
        std::fs::create_dir_all(dist.join("assets")).unwrap();
        std::fs::write(
            dist.join("index.html"),
            "<html><head></head><script src=\"./assets/app-abc123.js\"></script></html>",
        )
        .unwrap();
        std::fs::write(dist.join("assets/app-abc123.js"), "let a = 1;").unwrap();
        std::fs::write(t.join("secret.txt"), "not yours").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(t.join("secret.txt"), dist.join("link.txt")).unwrap();
        let ui = WebUi::load(&dist).unwrap();
        (t, ui)
    }

    fn rand_name() -> String {
        use std::sync::atomic::{AtomicU32, Ordering};
        static N: AtomicU32 = AtomicU32::new(0);
        format!(
            "{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        )
    }

    async fn get(ui: &WebUi, path: &str) -> (StatusCode, String, String) {
        let req = Request::builder()
            .uri(path)
            .body(axum::body::Body::empty())
            .unwrap();
        let r = ui.fallback(req).await;
        let kind = r.headers()[header::CONTENT_TYPE].to_str().unwrap().into();
        let status = r.status();
        let body = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        (status, kind, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn the_build_is_served_and_every_page_is_the_index() {
        let (t, ui) = build();
        let (code, kind, body) = get(&ui, "/assets/app-abc123.js").await;
        assert_eq!(code, StatusCode::OK);
        assert!(kind.contains("javascript"), "{kind}");
        assert_eq!(body, "let a = 1;");
        for page in ["/", "/index.html", "/library", "/games/PPSA01234"] {
            let (code, kind, body) = get(&ui, page).await;
            assert_eq!(code, StatusCode::OK, "{page}");
            assert!(kind.starts_with("text/html"), "{page}: {kind}");
            assert!(
                body.contains("src=\"/assets/app-abc123.js\""),
                "{page}: {body}"
            );
        }
        let _ = std::fs::remove_dir_all(t);
    }

    /// A missing font or script must not come back as the page with a 200.
    #[tokio::test]
    async fn a_missing_file_or_route_is_a_404() {
        let (t, ui) = build();
        for path in [
            "/assets/gone-abc123.js",
            "/assets/my%20gone.woff2",
            "/api/nope",
        ] {
            assert_eq!(get(&ui, path).await.0, StatusCode::NOT_FOUND, "{path}");
        }
        let _ = std::fs::remove_dir_all(t);
    }

    #[tokio::test]
    async fn nothing_outside_the_build_is_served() {
        let (t, ui) = build();
        for path in [
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/assets/../../secret.txt",
            "/..%2fsecret.txt",
            "/link.txt",
        ] {
            let (code, _, body) = get(&ui, path).await;
            assert_eq!(code, StatusCode::NOT_FOUND, "{path}");
            assert!(!body.contains("not yours"), "{path}");
        }
        let _ = std::fs::remove_dir_all(t);
    }

    #[test]
    fn a_folder_without_the_page_is_no_build() {
        let t = crate::test_tmp::temp_path(format!("ps5u-webui-{}", rand_name()));
        std::fs::create_dir_all(&t).unwrap();
        assert!(WebUi::load(&t).is_err());
        assert!(WebUi::load(&t.join("gone")).is_err());
        let _ = std::fs::remove_dir_all(t);
    }
}
