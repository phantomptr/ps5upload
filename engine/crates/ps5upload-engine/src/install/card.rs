//! The name and cover shown for an install on the PS5's Downloads/Copies list.

use std::path::{Path, PathBuf};

use axum::{
    body::Body,
    extract::Path as AxumPath,
    http::{header, Response, StatusCode},
};
use ps5upload_core::installer_client::Card;
use ps5upload_pkg::kind::Kind;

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
    crate::remote::store::data_dir()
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
            Some(format!("{origin}/pkg-host/icon/{name}"))
        })
        .unwrap_or_default();
    Card {
        name: card_name(&f),
        icon_url,
    }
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
        .and_then(safe_content_id)
        .map(|cid| icon_dir().join(format!("{cid}.png")));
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
