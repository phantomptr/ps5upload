#![cfg(unix)]
//! P3 Task 19: the old transfer and management servers, the transaction table, the spool and ports
//! 9113/9114 are gone from the payload. runtime.c is not compiled on the host, so these are checks
//! of the payload's own sources (and of the built ELF when one is newer than every source).
use std::path::{Path, PathBuf};

fn payload() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../payload")
}

/// The AVA1 library's C, which the payload builds in (it lived at payload/ava1/ before the split).
fn ava1_c() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../third_party/ava1/c")
}

/// `p`'s name relative to the payload, with the library's files under `ava1/` as the payload's
/// own tables (cross_device.h's rename audit) name them.
fn rel(p: &Path) -> String {
    match p.strip_prefix(payload()) {
        Ok(r) => r.to_string_lossy().to_string(),
        Err(_) => format!(
            "ava1/{}",
            p.strip_prefix(ava1_c()).unwrap().to_string_lossy()
        ),
    }
}

/// Whether `t` calls the function `name` itself: `name(` not preceded by an identifier
/// character or a member access, so `vinput_relay_bind(` and `b->bind(` are not a socket `bind(`.
fn calls(t: &str, name: &str) -> bool {
    let pat = format!("{name}(");
    t.match_indices(&pat).any(|(i, _)| {
        !t[..i]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '>')
    })
}

/// Every C/H source of the payload and of the AVA1 library it builds in (except the vendored third
/// party code).
fn sources() -> Vec<(PathBuf, String)> {
    let mut out = Vec::new();
    let mut stack = vec![payload(), ava1_c()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            let name = p.file_name().unwrap().to_string_lossy().to_string();
            if p.is_dir() {
                if name == "third_party" || name == "build" || name == "fuzz" {
                    continue;
                }
                stack.push(p);
            } else if matches!(
                p.extension().and_then(|e| e.to_str()),
                Some("c") | Some("h") | Some("inc") | Some("def") | Some("py")
            ) {
                let t = std::fs::read_to_string(&p).unwrap_or_default();
                out.push((p, t));
            }
        }
    }
    out
}

#[test]
fn c_payload_binds_only_9120() {
    let files = sources();
    // The retired ports and the constants that carried them are gone from every source.
    for (p, t) in &files {
        for banned in [
            "PS5UPLOAD2_RUNTIME_PORT",
            "PS5UPLOAD2_MGMT_PORT",
            "PS5UPLOAD2_MAX_MGMT_THREADS",
            "runtime_server_loop",
            "runtime_mgmt_server_loop",
            "create_listener",
            "mgmt_listener_fd",
        ] {
            assert!(!t.contains(banned), "{} still names {banned}", p.display());
        }
    }
    // runtime.c opens no socket of its own: no listener, no accept loop.
    let rt = std::fs::read_to_string(payload().join("src/runtime.c")).unwrap();
    for banned in ["bind", "listen", "accept"] {
        assert!(!calls(&rt, banned), "runtime.c still calls {banned}(");
    }
    // The helper's only listener is the AVA1 server; the installer daemon and the SMB daemon
    // (separate processes) have their own.
    let mut binders: Vec<String> = files
        .iter()
        .filter(|(_, t)| calls(t, "bind") || calls(t, "listen"))
        .map(|(p, _)| rel(p))
        .collect();
    binders.retain(|p| {
        !p.ends_with(".py")
            && !p.starts_with("tests/")
            && !p.starts_with("installer/")
            && !p.starts_with("smb/")
            // Standalone probes (payload/tools/), never part of the helper.
            && !p.starts_with("tools/")
    });
    // The keyboard & mouse companion (payload/vinput/, a process of its own) listens on the
    // console's loopback only; its loop lives in src/ so the host tests can run it.
    let comp = std::fs::read_to_string(payload().join("src/vinput_companion.c")).unwrap();
    assert!(
        comp.contains("htonl(INADDR_LOOPBACK)"),
        "the keyboard & mouse companion must listen on 127.0.0.1 only"
    );
    binders.retain(|p| p != "src/vinput_companion.c" && !p.starts_with("vinput/"));
    // The USB Ethernet adapter daemon (payload/usbnet/, a process of its own): its control port
    // is on the console's loopback only, and what it serves on the adapter is lwIP's, never the
    // kernel's (fwd_lwip.c uses lwip_bind/lwip_listen, which this check does not count).
    let usbnet = std::fs::read_to_string(payload().join("usbnet/main.c")).unwrap();
    assert!(
        usbnet.contains("htonl(INADDR_LOOPBACK)") && !usbnet.contains("INADDR_ANY"),
        "the USB adapter daemon's control port must be on 127.0.0.1 only"
    );
    binders.retain(|p| !p.starts_with("usbnet/"));
    // The SMB daemon listens on the console's loopback only: the helper is its one client.
    let smbd = std::fs::read_to_string(payload().join("smb/smbd_main.c")).unwrap();
    assert!(
        smbd.contains("htonl(INADDR_LOOPBACK)"),
        "the SMB daemon must listen on 127.0.0.1 only"
    );
    // Stream install from a share (#1073): the SMB daemon serves the package to Sony's installer
    // on the console's loopback only, on a port the system picks, through its one bind.
    let serve = std::fs::read_to_string(payload().join("smb/smbd_serve.c")).unwrap();
    assert!(
        serve.contains("htonl(INADDR_LOOPBACK)")
            && !serve.contains("INADDR_ANY")
            && serve.matches("bind(").count() == 1,
        "the stream install server must bind 127.0.0.1 only, once"
    );
    let lb = serve
        .split("static int listen_loopback(")
        .nth(1)
        .and_then(|t| t.split("\n}\n").next())
        .expect("smbd_serve.c defines listen_loopback");
    assert!(
        lb.contains("htonl(INADDR_LOOPBACK)") && lb.contains("bind("),
        "smbd_serve.c's listen_loopback must bind 127.0.0.1"
    );
    // The port list (net.ports) binds each port and closes it at once to see whether it is
    // taken; it never listens, so it opens no listener.
    let ports = std::fs::read_to_string(payload().join("src/net_ports.c")).unwrap();
    assert!(!ports.contains("listen("), "net_ports.c must never listen");
    binders.retain(|p| p != "src/net_ports.c");
    // The rest-mode check (power_phase.c) binds a UDP socket on the console's loopback, sends
    // itself one byte and closes it: no listener, nothing reachable from the network.
    let phase = std::fs::read_to_string(payload().join("src/power_phase.c")).unwrap();
    assert!(
        phase.contains("htonl(INADDR_LOOPBACK)") && phase.contains("SOCK_DGRAM"),
        "power_phase.c's check must stay a loopback UDP socket"
    );
    assert!(
        !phase.contains("listen("),
        "power_phase.c must never listen"
    );
    binders.retain(|p| p != "src/power_phase.c");
    // PS5Upload Play's app API (app_api.h) listens on the console's loopback only, whatever
    // Minion's LAN setting says: never INADDR_ANY.
    let app_api = std::fs::read_to_string(payload().join("src/app_api_server.c")).unwrap();
    assert!(
        app_api.contains("htonl(INADDR_LOOPBACK)") && !app_api.contains("INADDR_ANY"),
        "the app API must listen on 127.0.0.1 only"
    );
    binders.retain(|p| p != "src/app_api_server.c");
    // Stream & Install's relay (stream_relay.h) listens on the console's loopback only: the
    // installer's side (SRELAY_HTTP_PORT) is for Sony's installer on the console itself, and the
    // lane port (SRELAY_LANE_PORT) is reached from the engine only through the USB adapter
    // daemon's forward (usbnet/fwd.c listens on lwIP and joins each connection to 127.0.0.1), never
    // on the console's own network interfaces. Both go through its one bind, listen_loopback.
    let relay = std::fs::read_to_string(payload().join("src/stream_relay.c")).unwrap();
    assert!(
        !relay.contains("INADDR_ANY") && relay.matches("bind(").count() == 1,
        "the relay must have exactly one bind, and never INADDR_ANY"
    );
    let lb = relay
        .split("static int listen_loopback(")
        .nth(1)
        .and_then(|t| t.split("\n}\n").next())
        .expect("stream_relay.c defines listen_loopback");
    assert!(
        lb.contains("htonl(INADDR_LOOPBACK)") && lb.contains("bind("),
        "the relay's listen_loopback must bind 127.0.0.1"
    );
    assert_eq!(
        relay.matches("listen_loopback(").count(),
        3,
        "the relay opens exactly two listeners (installer HTTP and lane), both through listen_loopback"
    );
    assert!(
        relay.contains("listen_loopback(g_http_port,")
            && relay.contains("listen_loopback(g_lane_port,"),
        "the relay's two listeners are the installer port and the lane port"
    );
    let relay_h = std::fs::read_to_string(payload().join("include/stream_relay.h")).unwrap();
    let proto = std::fs::read_to_string(payload().join("include/usbnet_proto.h")).unwrap();
    assert!(
        relay_h.contains("#define SRELAY_LANE_PORT 9186")
            && proto.contains("#define USBNET_RELAY_PORT 9186")
            && relay.contains("SRELAY_LANE_PORT == USBNET_RELAY_PORT"),
        "the lane port must be the one the USB adapter forwards"
    );
    let fwd = std::fs::read_to_string(payload().join("usbnet/fwd.c")).unwrap();
    assert!(
        fwd.contains("{USBNET_RELAY_PORT,") && fwd.contains("htonl(INADDR_LOOPBACK)"),
        "the USB adapter must forward the lane port to 127.0.0.1"
    );
    binders.retain(|p| p != "src/stream_relay.c");
    // The tailnet node's "also reach these ports" forwards a tailnet connection to the same port on
    // 127.0.0.1, so every port above that trusts its callers for being on the console's loopback
    // must be one it never forwards (EXTRA_RESERVED), not even with "All TCP ports".
    let node = std::fs::read_to_string(payload().join("src/tailnet_node.c")).unwrap();
    let reserved = node
        .split("static const uint16_t EXTRA_RESERVED[] = {")
        .nth(1)
        .and_then(|t| t.split("};").next())
        .expect("tailnet_node.c lists EXTRA_RESERVED");
    let header_port = |file: &str, name: &str| -> String {
        let t = std::fs::read_to_string(payload().join(file)).unwrap();
        t.lines()
            .find_map(|l| l.strip_prefix(&format!("#define {name} ")))
            .unwrap_or_else(|| panic!("{file} defines {name}"))
            .split_whitespace()
            .next()
            .unwrap()
            .to_string()
    };
    for (file, name) in [
        ("include/config.h", "PLAY_APP_API_PORT"),
        ("include/config.h", "PLAY_APP_FORWARD_PORT"),
        ("include/smbd_proto.h", "SMBD_PORT"),
        ("include/vinput_wire.h", "VWIRE_PORT"),
        ("include/usbnet_proto.h", "USBNET_PORT"),
        ("include/stream_relay.h", "SRELAY_LANE_PORT"),
        ("include/stream_relay.h", "SRELAY_HTTP_PORT"),
    ] {
        let port = header_port(file, name);
        assert!(
            reserved.contains(name) || reserved.contains(&format!("{port},")),
            "{name} ({port}) is a console-only port: tailnet_node.c's EXTRA_RESERVED must list it"
        );
    }
    binders.sort();
    assert_eq!(
        binders,
        vec![
            "ava1/ava1_server.c",
            "src/life_port.c",
            "src/webui_server.c"
        ],
        "only the AVA1 server (9120), the \"still running\" port (9121, accepts and drops, #903) \
         and the console web UI server (WEBUI_PORT) open a listener"
    );
    // The AVA1 server binds AVA1_DEFAULT_PORT; the only other helper port is the web UI's.
    let cfg = std::fs::read_to_string(payload().join("include/config.h")).unwrap();
    assert!(!cfg.contains("9113") && !cfg.contains("9114"));
    assert!(cfg.contains("#define WEBUI_PORT 9180"));
    let gen = std::fs::read_to_string(ava1_c().join("gen/ava1_gen.h")).unwrap();
    assert!(gen.contains("AVA1_DEFAULT_PORT 9120"));
}

#[test]
fn c_first_start_never_creates_the_retired_directories() {
    let cfg = std::fs::read_to_string(payload().join("include/config.h")).unwrap();
    assert!(!cfg.contains("PS5UPLOAD2_TX_DIR") && !cfg.contains("PS5UPLOAD2_SPOOL_DIR"));
    let rt = std::fs::read_to_string(payload().join("src/runtime.c")).unwrap();
    assert!(!rt.contains("ps5upload/tx") && !rt.contains("ps5upload/spool"));
}

#[test]
fn c_no_frame_magic_ftx2_in_the_binary() {
    // Sources: no "FTX2" text, no magic constant, no 9113/9114 outside the migration shim.
    for (p, t) in sources() {
        let lower = t.to_lowercase();
        assert!(!lower.contains("ftx2"), "{} still says FTX2", p.display());
        assert!(
            !lower.contains("0x32585446"),
            "{} has the magic",
            p.display()
        );
        for port in ["9113", "9114"] {
            let bytes = t.as_bytes();
            let mut i = 0;
            while let Some(k) = t[i..].find(port) {
                let a = i + k;
                let before = a.checked_sub(1).map(|j| bytes[j]);
                let after = bytes.get(a + 4).copied();
                let digit = |b: Option<u8>| b.map(|c| c.is_ascii_digit()).unwrap_or(false);
                assert!(
                    digit(before) || digit(after),
                    "{} names the retired port {port}",
                    p.display()
                );
                i = a + 4;
            }
        }
    }
    // The ELF, when one is built and newer than every source: no magic, frame-name or port text is left.
    let elf = payload().join("ps5upload.elf");
    let Ok(meta) = std::fs::metadata(&elf) else {
        eprintln!("no ps5upload.elf: binary check skipped (build it with the SDK)");
        return;
    };
    let built = meta.modified().unwrap();
    let mut newest = std::time::UNIX_EPOCH;
    let mut stack = vec![payload().join("src"), payload().join("include"), ava1_c()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                stack.push(p);
            } else if let Ok(m) = std::fs::metadata(&p).and_then(|m| m.modified()) {
                newest = newest.max(m);
            }
        }
    }
    if newest > built {
        eprintln!("ps5upload.elf is older than the sources: binary check skipped");
        return;
    }
    let bin = std::fs::read(&elf).unwrap();
    let count = |needle: &[u8]| bin.windows(needle.len()).filter(|w| *w == needle).count();
    assert_eq!(count(b"FTX2"), 0, "FTX2 appears in the ELF");
    for s in [
        &b"transfer_listener"[..],
        b"mgmt listener",
        b"BEGIN_TX",
        b"STREAM_SHARD",
        b"/data/ps5upload/tx",
        b"/data/ps5upload/spool",
    ] {
        assert_eq!(
            count(s),
            0,
            "{} still in the ELF",
            String::from_utf8_lossy(s)
        );
    }
}

#[test]
fn c_wire_constants_test_removed_not_skipped() {
    // payload_c_wire_constants_match went with the ftx2-proto crate's cross-check of runtime.c: it is
    // deleted, not #[ignore]d.
    let engine = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../crates");
    let mut stack = vec![engine];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                if p.file_name().unwrap() == "target" {
                    continue;
                }
                stack.push(p);
            } else if p.extension().and_then(|e| e.to_str()) == Some("rs")
                && p.file_name().unwrap() != "payload_cutover.rs"
            {
                let t = std::fs::read_to_string(&p).unwrap_or_default();
                assert!(
                    !t.contains("payload_c_wire_constants_match"),
                    "{} still has the cross-check",
                    p.display()
                );
            }
        }
    }
}

/// Counts the rename(2) calls of every payload source file (comments skipped).
fn rename_sites() -> std::collections::BTreeMap<String, usize> {
    let mut out = std::collections::BTreeMap::new();
    for dir in ["src", "ava1", "installer"] {
        let root = if dir == "ava1" {
            ava1_c()
        } else {
            payload().join(dir)
        };
        for e in std::fs::read_dir(root).unwrap() {
            let p = e.unwrap().path();
            if p.extension().and_then(|e| e.to_str()) != Some("c") {
                continue;
            }
            let t = std::fs::read_to_string(&p).unwrap();
            let n = t
                .lines()
                .filter(|l| {
                    let l = l.trim_start();
                    !(l.starts_with("/*") || l.starts_with('*') || l.starts_with("//"))
                })
                .map(|l| {
                    let code = l.split("/*").next().unwrap_or(l);
                    let b = code.as_bytes();
                    let mut hits = 0;
                    let mut i = 0;
                    while let Some(k) = code[i..].find("rename(") {
                        let a = i + k;
                        let prev = a.checked_sub(1).map(|j| b[j]);
                        if !prev
                            .map(|c| c == b'_' || c.is_ascii_alphanumeric())
                            .unwrap_or(false)
                        {
                            hits += 1;
                        }
                        i = a + 7;
                    }
                    hits
                })
                .sum::<usize>();
            if n > 0 {
                out.insert(
                    format!("{dir}/{}", p.file_name().unwrap().to_string_lossy()),
                    n,
                );
            }
        }
    }
    out
}

#[test]
fn c_every_rename_site_is_audited() {
    // The audit table in cross_device.h lists every file with a rename(2) call and how many; a new site
    // must be added there with its reason (in the same directory, or guarded by the device check).
    let h = std::fs::read_to_string(payload().join("include/cross_device.h")).unwrap();
    let mut table = std::collections::BTreeMap::new();
    for l in h.lines() {
        let l = l.trim_start_matches([' ', '*']).trim();
        let mut it = l.split_whitespace();
        if let (Some(f), Some(n), Some(kind)) = (it.next(), it.next(), it.next()) {
            if (f.starts_with("src/") || f.starts_with("ava1/") || f.starts_with("installer/"))
                && f.ends_with(".c")
                && (kind == "dir" || kind == "guard" || kind == "1")
            {
                table.insert(f.to_string(), n.parse::<usize>().unwrap());
            }
        }
    }
    assert!(table.len() >= 10, "the audit table is in cross_device.h");
    assert_eq!(
        table,
        rename_sites(),
        "cross_device.h's RENAME AUDIT table is out of date"
    );
}
