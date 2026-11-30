//! Download links found on a web page, for a direct download whose link opened a page.
//!
//! A share page (a file host's "click to download" page) links to the real file. This reads the
//! page and keeps links (`<a href>`, `<area href>`) with supported file names in page order.
//! The user picks a link, and the PS5 makes the first request to it.
//!
//! A link the page only builds with scripts, sends through a form, or keeps behind a captcha or
//! a wait is out of reach: the list is then empty, and the user copies the link from a browser.

use std::io::Read;
use std::time::Duration;

use scraper::{Html, Selector};
use serde::Serialize;
use url::Url;

/// The most of a page that is read, and the longest a fetch may take.
pub(crate) const PAGE_CAP: u64 = 2 * 1024 * 1024;
pub(crate) const PAGE_TIMEOUT: Duration = Duration::from_secs(15);
/// The most links offered.
pub(crate) const LINKS_MAX: usize = 20;
/// What the PS5 helper sends as its User-Agent (payload/src/http_download.c).
const HELPER_USER_AGENT: &str = "ps5upload";

/// The file types a link may end in to be offered: PS5 packages and images, archives,
/// installers, disk images, and common documents and media. No web pages, images or assets.
const FILE_TYPES: &[&str] = &[
    "pkg", "ffpkg", "exfat", "ffpfs", "elf", "bin", "iso", "img", "zip", "7z", "rar", "tar", "gz",
    "tgz", "xz", "bz2", "zst", "lz4", "exe", "msi", "dmg", "apk", "ipa", "deb", "rpm", "appimage",
    "jar", "txt", "pdf", "epub", "mp4", "mkv", "mp3",
];

/// One link found on a page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct PageLink {
    pub url: String,
    /// The link's text on the page, or its file name when it has none.
    pub label: String,
    pub file_name: Option<String>,
    pub host: String,
    /// On another site than the page: worth a look before choosing it.
    pub other_site: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct PageLinks {
    /// The page that was read: the link itself, since redirects are not followed here.
    pub page_url: String,
    pub links: Vec<PageLink>,
}

/// Fetches `url` as a web page and lists its download links. Blocking. Only the exact `url` is
/// requested, the link the PS5 already found a web page at: a redirect is not followed (its
/// target could be a one-use file link, which the PS5 must be the first to request), and a
/// response that is not HTML is refused before its body is read.
pub(crate) fn fetch_and_extract(url: &str) -> Result<PageLinks, String> {
    let page = Url::parse(url).map_err(|_| "The page address is not valid".to_string())?;
    let agent = crate::remote_pkg::build_agent(1, false);
    let mut resp = agent
        .get(url)
        // As the PS5 asks: a site that answers browsers and download tools differently gives
        // this page what it gave the PS5.
        .header("User-Agent", HELPER_USER_AGENT)
        .header("Accept", "text/html,application/xhtml+xml")
        .config()
        .timeout_global(Some(PAGE_TIMEOUT))
        .max_redirects(0)
        .build()
        .call()
        .map_err(|e| format!("Could not open the page: {e}"))?;
    if resp.status().is_redirection() {
        // Offered as the only link, unrequested: picking it makes the PS5 request it.
        let location = resp.headers().get("location").and_then(|v| v.to_str().ok());
        return Ok(PageLinks {
            page_url: url.to_string(),
            links: vec![redirect_link(&page, location)?],
        });
    }
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !(content_type.starts_with("text/html") || content_type.starts_with("application/xhtml+xml"))
    {
        return Err("The link no longer opens a web page".into());
    }
    let mut body = Vec::new();
    resp.body_mut()
        .with_config()
        .limit(PAGE_CAP + 1)
        .reader()
        .take(PAGE_CAP + 1)
        .read_to_end(&mut body)
        .map_err(|e| format!("Could not read the page: {e}"))?;
    if body.len() as u64 > PAGE_CAP {
        return Err("The page is too large to look for download links".into());
    }
    Ok(PageLinks {
        links: extract(&String::from_utf8_lossy(&body), &page),
        page_url: url.to_string(),
    })
}

/// The download links on `html`, a page at `page`, in page order, at most [`LINKS_MAX`].
pub(crate) fn extract(html: &str, page: &Url) -> Vec<PageLink> {
    let doc = Html::parse_document(html);
    let base = doc
        .select(&Selector::parse("base[href]").expect("a fixed selector"))
        .next()
        .and_then(|b| b.value().attr("href"))
        .and_then(|href| page.join(href.trim()).ok())
        .unwrap_or_else(|| page.clone());
    let mut links: Vec<PageLink> = Vec::new();
    for el in doc.select(&Selector::parse("a[href], area[href]").expect("a fixed selector")) {
        let Some(url) = el
            .value()
            .attr("href")
            .and_then(|href| resolve(&base, href))
        else {
            continue;
        };
        let Some(file_name) = file_name_of(&url) else {
            continue;
        };
        if same_page(&url, page) || downgrade(page, &url) {
            continue;
        }
        let url_text = url.to_string();
        if links.iter().any(|l| l.url == url_text) {
            continue;
        }
        let text = el.text().collect::<Vec<_>>().join(" ");
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let label = if text.is_empty() {
            file_name.clone()
        } else {
            text
        };
        links.push(link(page, &url, label, Some(file_name)));
        if links.len() == LINKS_MAX {
            break;
        }
    }
    links
}

/// The one link a redirecting page offers: where it redirects. Not an unencrypted target of an
/// HTTPS page, which the PS5 refuses as a redirect and must not be offered as a fresh link.
fn redirect_link(page: &Url, location: Option<&str>) -> Result<PageLink, String> {
    let target = location
        .and_then(|location| resolve(page, location))
        .ok_or("The page redirects to an address that is not a web link")?;
    if downgrade(page, &target) {
        return Err(
            "The page redirects to an unencrypted http:// address, which is not offered".into(),
        );
    }
    let file_name = file_name_of(&target);
    Ok(link(
        page,
        &target,
        "This link redirects here".into(),
        file_name,
    ))
}

fn link(page: &Url, url: &Url, label: String, file_name: Option<String>) -> PageLink {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    PageLink {
        url: url.to_string(),
        label,
        file_name,
        other_site: site_of(&host) != site_of(page.host_str().unwrap_or_default()),
        host,
    }
}

/// An HTTPS page sending the user to plain HTTP: the PS5 refuses that step as a redirect, so it
/// is never offered as a link either.
fn downgrade(page: &Url, target: &Url) -> bool {
    page.scheme() == "https" && target.scheme() != "https"
}

/// A supported file name at the end of a link's path or immediately before `/download`.
fn file_name_of(url: &Url) -> Option<String> {
    let mut segments = url.path_segments()?;
    let last = percent_decode(segments.next_back()?);
    let name = if last == "download" {
        percent_decode(segments.next_back()?)
    } else {
        last
    };
    let (stem, ext) = name.rsplit_once('.')?;
    let ext = ext.to_ascii_lowercase();
    let part = ext.len() == 3
        && (ext.bytes().all(|b| b.is_ascii_digit())
            || (ext.starts_with('r') && ext[1..].bytes().all(|b| b.is_ascii_digit())));
    (!stem.is_empty() && (part || FILE_TYPES.contains(&ext.as_str()))).then_some(name)
}

fn resolve(base: &Url, raw: &str) -> Option<Url> {
    let raw = raw.trim();
    if raw.is_empty() || raw.starts_with('#') {
        return None;
    }
    let mut url = base.join(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    url.set_fragment(None);
    Some(url)
}

fn same_page(url: &Url, page: &Url) -> bool {
    let mut page = page.clone();
    page.set_fragment(None);
    *url == page
}

/// The registrable part of a host, roughly: the last two labels, or three under a short
/// second-level name (`example.co.uk`).
fn site_of(host: &str) -> String {
    let labels: Vec<&str> = host.trim_end_matches('.').split('.').collect();
    let keep = match labels.as_slice() {
        [.., second, last] if last.len() == 2 && second.len() <= 3 && labels.len() > 2 => 3,
        _ => 2,
    };
    labels[labels.len().saturating_sub(keep)..]
        .join(".")
        .to_ascii_lowercase()
}

/// A path segment with its `%XX` escapes decoded. A "+" stays a "+": only a query string
/// means a space by it.
fn percent_decode(segment: &str) -> String {
    let hex = |b: Option<&u8>| b.and_then(|b| (*b as char).to_digit(16));
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match (bytes[i], hex(bytes.get(i + 1)), hex(bytes.get(i + 2))) {
            (b'%', Some(hi), Some(lo)) => {
                out.push((hi * 16 + lo) as u8);
                i += 3;
            }
            (b, _, _) => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(url: &str, html: &str) -> Vec<PageLink> {
        extract(html, &Url::parse(url).unwrap())
    }

    fn urls(links: &[PageLink]) -> Vec<&str> {
        links.iter().map(|l| l.url.as_str()).collect()
    }

    #[test]
    fn a_share_page_offers_its_download_link() {
        let html = include_str!("../tests/fixtures/link_extract/share-page.html");
        let links = page(
            "https://www.mediafire.com/file/0abcdefghijklmn/test.txt/file",
            html,
        );
        // Only the file: the share, repair, survey, promo, app and footer links end in no
        // file type.
        assert_eq!(links.len(), 1, "{links:#?}");
        assert!(links[0]
            .url
            .starts_with("https://download850.mediafire.com/FAKETOKEN"));
        assert_eq!(links[0].file_name.as_deref(), Some("test.txt"));
        assert_eq!(links[0].label, "Download (23B)");
        assert!(!links[0].other_site);
    }

    #[test]
    fn only_links_ending_in_a_file_type_are_offered() {
        let html = r#"<a href="https://www.linkedin.com/company/sourceforge.net">LinkedIn</a>
            <a href="/download?id=7">Download</a>
            <a href="/about.html">About</a>
            <a href="/logo.png">Logo</a>
            <a href="https://mirror.test/x/game.pkg">Mirror</a>
            <a href="/files/game.7z.001">Part 1</a>
            <a href="/files/game.r00">Part r00</a>
            <a href="/files/Game%20Name.ISO"></a>"#;
        let links = page("https://files.test/p", html);
        assert_eq!(
            urls(&links),
            [
                "https://mirror.test/x/game.pkg",
                "https://files.test/files/game.7z.001",
                "https://files.test/files/game.r00",
                "https://files.test/files/Game%20Name.ISO",
            ],
            "{links:#?}"
        );
        assert!(links[0].other_site);
        // No text: the file name is the label.
        assert_eq!(links[3].label, "Game Name.ISO");
    }

    #[test]
    fn a_download_suffix_keeps_the_file_name_and_full_url() {
        let html = r#"<a href="/files/tool.7z/download?mirror=one&amp;token=a%2Bb">Download tool</a>
            <a href="/files/other%20tool.7z/%64ownload?token=a%2Bb">Download other tool</a>
            <a href="/files/latest/download">Latest download</a>
            <a href="/files/tool.7z/details/download">Download settings</a>"#;
        let links = page("https://files.test/project", html);
        assert_eq!(
            urls(&links),
            [
                "https://files.test/files/tool.7z/download?mirror=one&token=a%2Bb",
                "https://files.test/files/other%20tool.7z/%64ownload?token=a%2Bb",
            ]
        );
        assert_eq!(links[0].file_name.as_deref(), Some("tool.7z"));
        assert_eq!(links[1].file_name.as_deref(), Some("other tool.7z"));
    }

    #[test]
    fn relative_links_resolve_against_the_base_and_repeat_once() {
        let html = r##"<head><base href="https://files.test/base/"></head>
            <a href="bin/tool.7z">Download tool.7z</a>
            <a href="bin/tool.7z#again">tool.7z again</a>
            <a href="#top">Top</a><a href="mailto:a@b.test">Mail</a>"##;
        let links = page("https://files.test/page", html);
        assert_eq!(urls(&links), ["https://files.test/base/bin/tool.7z"]);
        assert_eq!(links[0].label, "Download tool.7z");
    }

    #[test]
    fn an_https_page_never_offers_an_http_link() {
        let html = r#"<a href="http://dl.files.test/k/game.pkg">Download</a>
            <a href="https://dl.files.test/k/game.pkg">Download</a>"#;
        assert_eq!(
            urls(&page("https://files.test/f", html)),
            ["https://dl.files.test/k/game.pkg"]
        );
        // A plain-HTTP page may offer plain-HTTP links: nothing is downgraded.
        assert_eq!(page("http://files.test/f", html).len(), 2);
    }

    #[test]
    fn the_list_is_capped() {
        let html: String = (0..30)
            .map(|i| format!(r#"<a href="https://dl.x.test/f{i}.zip">f{i}</a>"#))
            .collect();
        assert_eq!(page("https://x.test/p", &html).len(), LINKS_MAX);
    }

    #[test]
    fn a_redirect_from_https_to_http_is_not_offered() {
        let https = Url::parse("https://files.test/s/abc").unwrap();
        assert!(
            redirect_link(&https, Some("http://dl.files.test/k/game.pkg"))
                .unwrap_err()
                .contains("unencrypted http://")
        );
        let link = redirect_link(&https, Some("/k/game.pkg")).unwrap();
        assert_eq!(link.url, "https://files.test/k/game.pkg");
        let http = Url::parse("http://files.test/s/abc").unwrap();
        assert!(redirect_link(&http, Some("http://dl.files.test/k/game.pkg")).is_ok());
        assert!(redirect_link(&https, Some("ftp://files.test/x")).is_err());
        assert!(redirect_link(&https, None).is_err());
    }

    /// Serves one response on a local port and returns its URL.
    fn serve_once(head: &'static str, body: Vec<u8>) -> String {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0u8; 4096];
                let _ = stream.read(&mut request);
                let _ = write!(
                    stream,
                    "{head}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(&body);
            }
        });
        format!("http://{addr}/f/k/tool.7z/file")
    }

    #[test]
    fn a_redirect_is_offered_and_its_target_never_requested() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let target = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let target_addr = target.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let counted = hits.clone();
        target.set_nonblocking(true).unwrap();
        std::thread::spawn(move || {
            for _ in 0..40 {
                if target.accept().is_ok() {
                    counted.fetch_add(1, Ordering::SeqCst);
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        });
        let location = format!("http://{target_addr}/once/tool.7z");
        let head: &'static str =
            Box::leak(format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\n").into_boxed_str());
        let url = serve_once(head, Vec::new());
        let found = fetch_and_extract(&url).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "the redirect target was requested"
        );
        assert_eq!(found.page_url, url);
        assert_eq!(found.links.len(), 1);
        assert_eq!(found.links[0].url, location);
        assert_eq!(found.links[0].label, "This link redirects here");
        assert_eq!(found.links[0].file_name.as_deref(), Some("tool.7z"));
    }

    #[test]
    fn the_page_is_asked_for_as_the_ps5_asks() {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let n = stream.read(&mut request).unwrap();
            let body = b"<p>no links</p>";
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(body);
            String::from_utf8_lossy(&request[..n]).to_ascii_lowercase()
        });
        fetch_and_extract(&format!("http://{addr}/p")).unwrap();
        let request = seen.join().unwrap();
        assert!(
            request.contains("\r\nuser-agent: ps5upload\r\n"),
            "{request}"
        );
    }

    #[test]
    fn a_fetched_page_lists_its_links() {
        let url = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n",
            br#"<a href="/dl/k/tool.7z">Download</a>"#.to_vec(),
        );
        let found = fetch_and_extract(&url).unwrap();
        assert_eq!(found.page_url, url);
        assert_eq!(found.links.len(), 1);
        assert!(found.links[0].url.ends_with("/dl/k/tool.7z"));
    }

    #[test]
    fn a_link_that_is_not_a_page_is_refused_unread() {
        let url = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n",
            vec![0u8; 64 * 1024],
        );
        assert_eq!(
            fetch_and_extract(&url).unwrap_err(),
            "The link no longer opens a web page"
        );
    }

    #[test]
    fn an_oversized_page_is_refused() {
        let url = serve_once(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n",
            vec![b' '; PAGE_CAP as usize + 10],
        );
        assert_eq!(
            fetch_and_extract(&url).unwrap_err(),
            "The page is too large to look for download links"
        );
    }

    #[test]
    fn helpers() {
        assert_eq!(site_of("download850.mediafire.com"), "mediafire.com");
        assert_eq!(site_of("dl.files.example.co.uk"), "example.co.uk");
        let name = |u: &str| file_name_of(&Url::parse(u).unwrap());
        assert_eq!(
            name("https://h.test/x/game.pkg?t=1").as_deref(),
            Some("game.pkg")
        );
        assert_eq!(name("https://h.test/x/release-18.1.8"), None);
        // A "+" in a path is a "+", not a space; a lone or broken escape is kept as is.
        assert_eq!(
            name("https://h.test/files/C++%20Primer.pdf").as_deref(),
            Some("C++ Primer.pdf")
        );
        assert_eq!(percent_decode("100%25%zz%2"), "100%%zz%2");
        assert_eq!(name("https://h.test/x/.zip"), None);
    }
}
