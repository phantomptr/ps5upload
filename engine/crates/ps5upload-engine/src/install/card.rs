//! The name and cover shown for an install on the PS5's Downloads/Copies list.

use std::path::{Path, PathBuf};

use axum::{
    body::Body,
    extract::Path as AxumPath,
    http::{header, Response, StatusCode},
};
use ps5upload_core::installer_client::Card;
use ps5upload_pkg::kind::Kind;

/// Sony refuses a content name of 128 bytes or more with 0x80A30003 (127 accepted; measured on
/// FW 13.60). Daemon 1.6.4 falls back to the kind-only name then, but the cap keeps the title.
const MAX_NAME_BYTES: usize = 120;
const MAX_ICON_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Default, Clone)]
pub struct CardFacts {
    pub title: Option<String>,
    pub title_id: Option<String>,
    pub content_id: String,
    pub category: String,
    pub app_ver: Option<String>,
    pub content_type: u32,
    pub content_flags: u32,
}

fn kind_of(f: &CardFacts) -> Option<Kind> {
    let c = f.category.trim().to_ascii_lowercase();
    let c = c
        .strip_prefix("ps4")
        .or_else(|| c.strip_prefix("ps5"))
        .unwrap_or(&c)
        .to_string();
    if f.content_type != 0 {
        return Some(ps5upload_pkg::kind::classify(f.content_type, f.content_flags, &c).0);
    }
    if c.is_empty() {
        return None;
    }
    if c == "dp" {
        return Some(Kind::Patch);
    }
    Some(ps5upload_pkg::kind::classify_category(&c).0)
}

/// Collapses whitespace and control characters, and caps the result at `max` bytes.
fn one_line(s: &str, max: usize) -> String {
    let mut out = String::new();
    for word in s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
    {
        let sep = usize::from(!out.is_empty());
        if out.len() + sep + word.len() > max {
            if out.is_empty() {
                for ch in word.chars() {
                    if out.len() + ch.len_utf8() > max {
                        break;
                    }
                    out.push(ch);
                }
            }
            break;
        }
        if sep == 1 {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// The kind-only name every install sent before titles were: "PPSA01234 (Base)", or "".
pub fn kind_name(f: &CardFacts) -> String {
    let label = match kind_of(f) {
        Some(Kind::Patch) => "Update",
        Some(Kind::Dlc) => "DLC",
        _ => "Base",
    };
    match f.title_id.as_deref().map(str::trim) {
        Some(id) if !id.is_empty() => format!("{id} ({label})"),
        _ => String::new(),
    }
}

/// A card with the name only (no cover).
pub fn card_without_cover(f: &CardFacts) -> Card {
    Card {
        name: card_name(f),
        icon_url: String::new(),
        kind_name: kind_name(f),
        package_bytes: 0,
    }
}

pub fn card_name(f: &CardFacts) -> String {
    let kind = kind_of(f);
    let title = f
        .title
        .as_deref()
        .map(|t| one_line(t, MAX_NAME_BYTES))
        .filter(|t| !t.is_empty());
    let id = f
        .title_id
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty());
    let label = match kind {
        Some(Kind::Patch) => "Update",
        Some(Kind::Dlc) => "DLC",
        _ => "Base",
    };
    match (title, kind) {
        (Some(t), Some(Kind::Patch)) => {
            let ver = f
                .app_ver
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty());
            let suffix = match ver {
                Some(v) => format!(" (Update {v})"),
                None => " (Update)".to_string(),
            };
            let room = MAX_NAME_BYTES.saturating_sub(suffix.len());
            format!("{}{suffix}", one_line(&t, room))
        }
        (Some(t), _) => t,
        (None, _) => match id {
            Some(id) => format!("{id} ({label})"),
            None => String::new(),
        },
    }
}

fn safe_content_id(cid: &str) -> Option<&str> {
    let cid = cid.trim();
    let ok = (7..=48).contains(&cid.len())
        && cid
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    ok.then_some(cid)
}

pub fn icon_dir() -> PathBuf {
    ps5upload_core::state_dir::state_dir()
        .unwrap_or_else(|| PathBuf::from(".ps5upload"))
        .join("install-icons")
}

pub fn save_icon(dir: &Path, content_id: &str, png: &[u8]) -> Option<String> {
    let cid = safe_content_id(content_id)?;
    if png.len() > MAX_ICON_BYTES || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let name = format!("{cid}.png");
    let out = dir.join(&name);
    if std::fs::metadata(&out).is_ok_and(|m| m.len() == png.len() as u64) {
        return Some(name);
    }
    std::fs::create_dir_all(dir).ok()?;
    let tmp = dir.join(format!("{name}.tmp"));
    std::fs::write(&tmp, png).ok()?;
    std::fs::rename(&tmp, &out).ok()?;
    Some(name)
}

/// Blocking: reads the package.
pub fn card_for_host_file(path: &Path, mut f: CardFacts, origin: Option<&str>) -> Card {
    if let Some(h) = read_header(path) {
        if !h.title.trim().is_empty() {
            f.title = Some(h.title.clone());
        }
        if f.title_id.as_deref().is_none_or(|t| t.trim().is_empty()) && !h.title_id.is_empty() {
            f.title_id = Some(h.title_id.clone());
        }
        if f.content_id.trim().is_empty() {
            f.content_id = h.content_id.clone();
        }
        if f.category.trim().is_empty() {
            f.category = h.category.clone();
        }
        if f.app_ver.as_deref().is_none_or(|v| v.trim().is_empty()) && !h.app_ver.is_empty() {
            f.app_ver = Some(h.app_ver.clone());
        }
        f.content_type = h.content_type;
        f.content_flags = h.content_flags;
    }
    let icon_url = origin
        .and_then(|origin| {
            let png = crate::inspect::read_image(path, "pkg", "icon0.png").ok()?;
            let name = save_icon(&icon_dir(), &f.content_id, &png)?;
            icon_url_for(origin, &name)
        })
        .unwrap_or_default();
    Card {
        icon_url,
        ..card_without_cover(&f)
    }
}

/// Sony takes a longer cover link than an install link (202 bytes was accepted on FW 13.60,
/// where an install link or a content name of 128 is refused). Ours are about 70; held to 127
/// anyway, so an unusual address costs only the cover and never a refusal.
const MAX_ICON_URL_BYTES: usize = 127;
const ICON_TOKEN_TTL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

struct IconToken {
    file: String,
    last_used: std::time::Instant,
}

fn icon_tokens() -> &'static std::sync::Mutex<std::collections::HashMap<String, IconToken>> {
    static TOKENS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, IconToken>>,
    > = std::sync::OnceLock::new();
    TOKENS.get_or_init(Default::default)
}

/// The cover's link: a random token, never the content id. `/pkg-host/` answers anyone on the
/// network, and a content id is easy to guess, so a link named after it would tell any device
/// on the network which packages were installed from this computer.
fn icon_url_for(origin: &str, file: &str) -> Option<String> {
    let token = {
        let mut map = icon_tokens().lock().unwrap_or_else(|e| e.into_inner());
        let now = std::time::Instant::now();
        map.retain(|_, t| now.duration_since(t.last_used) < ICON_TOKEN_TTL);
        match map.iter_mut().find(|(_, t)| t.file == file) {
            Some((id, t)) => {
                t.last_used = now;
                id.clone()
            }
            None => {
                let id = uuid::Uuid::new_v4().simple().to_string()[..24].to_string();
                map.insert(
                    id.clone(),
                    IconToken {
                        file: file.to_string(),
                        last_used: now,
                    },
                );
                id
            }
        }
    };
    let url = format!("{origin}/pkg-host/icon/{token}.png");
    (url.len() <= MAX_ICON_URL_BYTES).then_some(url)
}

/// The saved cover a link's token stands for.
fn icon_file_for_token(token: &str) -> Option<String> {
    let mut map = icon_tokens().lock().unwrap_or_else(|e| e.into_inner());
    let t = map.get_mut(token)?;
    t.last_used = std::time::Instant::now();
    Some(t.file.clone())
}

fn read_header(path: &Path) -> Option<ps5upload_pkg::ReaderMetadata> {
    use std::io::{Read, Seek, SeekFrom};
    let file = std::cell::RefCell::new(std::fs::File::open(path).ok()?);
    ps5upload_pkg::metadata_from_reader(|off, len| {
        let mut f = file.borrow_mut();
        f.seek(SeekFrom::Start(off)).ok()?;
        let mut buf = Vec::new();
        (&mut *f).take(len).read_to_end(&mut buf).ok()?;
        Some(buf)
    })
}

pub async fn icon_handler(
    AxumPath(file): AxumPath<String>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
) -> Response<Body> {
    let found = file
        .strip_suffix(".png")
        .and_then(icon_file_for_token)
        .map(|name| icon_dir().join(name));
    let bytes = match found {
        Some(p) => tokio::fs::read(p).await.ok(),
        None => None,
    };
    crate::log_at!(
        Info,
        "install",
        "card cover {file} asked for by {} ({})",
        peer.ip(),
        if bytes.is_some() {
            "served"
        } else {
            "not found"
        }
    );
    let resp = match bytes {
        Some(b) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CONTENT_LENGTH, b.len())
            .header(header::CACHE_CONTROL, "public, max-age=86400")
            .body(Body::from(b)),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::empty()),
    };
    resp.unwrap_or_else(|_| {
        let mut r = Response::new(Body::empty());
        *r.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
        r
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(title: Option<&str>, category: &str) -> CardFacts {
        CardFacts {
            title: title.map(str::to_string),
            title_id: Some("PPSA01234".into()),
            content_id: "UP0000-PPSA01234_00-0000000000000000".into(),
            category: category.into(),
            app_ver: Some("01.08".into()),
            ..CardFacts::default()
        }
    }

    #[test]
    fn each_kind_gets_its_name() {
        assert_eq!(card_name(&facts(Some("Game"), "gd")), "Game");
        assert_eq!(card_name(&facts(Some("Game"), "gp")), "Game (Update 01.08)");
        assert_eq!(card_name(&facts(Some("Extra"), "ac")), "Extra");
        assert_eq!(card_name(&facts(None, "gd")), "PPSA01234 (Base)");
        assert_eq!(card_name(&facts(None, "gp")), "PPSA01234 (Update)");
        assert_eq!(card_name(&facts(None, "ac")), "PPSA01234 (DLC)");
        let none = CardFacts::default();
        assert_eq!(card_name(&none), "");
        assert_eq!(kind_name(&none), "");
    }

    #[test]
    fn the_kind_name_never_carries_the_title() {
        let c = card_without_cover(&facts(Some("Game"), "gd"));
        assert_eq!(c.name, "Game");
        assert_eq!(c.kind_name, "PPSA01234 (Base)");
        assert!(c.icon_url.is_empty());
    }

    #[test]
    fn long_and_wide_titles_are_cut_on_a_character_boundary() {
        // CJK is 3 bytes a character: 50 of them is 150 bytes, over the cap.
        let cjk = "\u{6e38}".repeat(50);
        let n = card_name(&facts(Some(&cjk), "gd"));
        assert_eq!(n, "\u{6e38}".repeat(40));
        // A patch keeps its version suffix within the cap.
        let p = card_name(&facts(Some(&"a".repeat(300)), "gp"));
        assert!(
            p.len() <= MAX_NAME_BYTES && p.ends_with(" (Update 01.08)"),
            "{p}"
        );
        // Control characters and line breaks become single spaces.
        assert_eq!(
            card_name(&facts(Some(" A\n\tB\u{0}\u{7f}C  "), "gd")),
            "A B C"
        );
        // A title of only whitespace falls back to the kind name.
        assert_eq!(card_name(&facts(Some(" \n "), "gd")), "PPSA01234 (Base)");
    }

    #[test]
    fn only_a_png_under_a_safe_content_id_is_saved() {
        let dir = crate::test_scratch(
            std::env::temp_dir().join(format!("ps5u-card-icons-{}", std::process::id())),
        );
        let png = b"\x89PNG\r\n\x1a\nrest".to_vec();
        let cid = "UP0000-PPSA01234_00-0000000000000000";
        let want = format!("{cid}.png");
        assert_eq!(save_icon(&dir, cid, &png).as_deref(), Some(want.as_str()));
        assert_eq!(std::fs::read(dir.join(&want)).unwrap(), png);
        assert!(save_icon(&dir, "../../etc/passwd", &png).is_none());
        assert!(save_icon(&dir, "UP0000/PPSA01234", &png).is_none());
        assert!(save_icon(&dir, cid, b"GIF89a....").is_none());
        let big = [png.clone(), vec![0u8; MAX_ICON_BYTES]].concat();
        assert!(save_icon(&dir, cid, &big).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_cover_link_names_a_token_not_the_content_id() {
        let file = "UP0000-PPSA01234_00-0000000000000000.png";
        let url = icon_url_for("http://192.168.1.20:19113", file).unwrap();
        assert!(!url.contains("PPSA01234"), "{url}");
        let token = url
            .strip_prefix("http://192.168.1.20:19113/pkg-host/icon/")
            .and_then(|t| t.strip_suffix(".png"))
            .unwrap();
        assert_eq!(token.len(), 24);
        assert_eq!(icon_file_for_token(token).as_deref(), Some(file));
        // The same cover keeps its link.
        assert_eq!(
            icon_url_for("http://192.168.1.20:19113", file).unwrap(),
            url
        );
        // Neither a content id nor a path finds a file.
        assert!(icon_file_for_token("UP0000-PPSA01234_00-0000000000000000").is_none());
        assert!(icon_file_for_token("../x").is_none());
    }

    #[test]
    fn a_cover_link_too_long_for_the_console_is_dropped() {
        let origin = format!("http://{}:19113", "h".repeat(90));
        assert!(icon_url_for(&origin, "A.png").is_none());
        let ok = icon_url_for("http://[fd00::1234:5678:9abc:def0]:19113", "B.png").unwrap();
        assert!(ok.len() <= MAX_ICON_URL_BYTES);
    }
}
