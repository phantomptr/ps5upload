// The fan-out to viewers, measured (included into `join::tests::viewers` after its tests, for
// their helpers): what each viewer costs the engine per picture, what it holds, and whether a
// player's pictures come any later for them, on the home network's path (a WebSocket over
// loopback into the engine's own guest sessions, the console's stream faked).
//
// `cargo test -p ps5upload-engine --release --lib viewers_fanout_bench -- --ignored --nocapture`
// (`FANOUT_SECS`, 10 by default; `FANOUT_RUNS`, 3).
//
// 13.0.8, an Apple Silicon Mac busy with other work (load 20-120), release build, 10 s a run,
// three runs each (ranges are the runs'), 31 KiB pictures at 60 a second:
//
// ```text
// viewers        engine µs/picture  allocations/picture  kB allocated/picture  heap held  player p50 / p99
// 0                    122-340           7.5                  31.6              0.4 MB    0.15-0.39 / 0.24-4.8 ms
// 1                    216-400          11.6                  32.0              0.7 MB    0.15-0.30 / 0.24-1.4 ms
// 2                    273-543          16.2                  32.5              1.0 MB    0.15-0.43 / 0.24-3.0 ms
// 4                    331-517          27.1                  33.6              1.6 MB    0.16-0.31 / 0.24-2.1 ms
// 4, one stalled       329-584          22.6                  33.2              2.6 MB    0.16-0.39 / 0.26-2.6 ms
// ```
//
// The one 31 KiB copy per picture is the stream's own; a viewer adds about 6 small allocations
// (0.5 kB, framing) and none of the picture. The heap held per viewer (about 300 kB) is mostly
// the two ends' WebSocket read buffers (128 KiB each, the test's client end counted too); a
// stalled viewer holds its own queue of pictures (about 1 MB) and nothing more.

/// One run of [`viewers_fanout_bench`]: what the engine spent and what the player got.
struct FanRun {
    viewers: usize,
    stalled: bool,
    frames: u64,
    used: crate::perf_probe::Used,
    /// The heap the engine held while streaming, over what it held before anyone came (the
    /// largest seen, bytes).
    held: i64,
    player: (Duration, Duration, Duration),
    player_got: u64,
    viewer_got: Vec<u64>,
    player_skipped: u64,
}

/// The heap held once the runtime has settled.
async fn live_heap_settled() -> i64 {
    tokio::time::sleep(Duration::from_millis(200)).await;
    crate::perf_probe::live()
}

/// A room with one player and `viewers` viewers (with `stalled`, the last one never reads after
/// its first picture), fed `secs` of a 1080p60 stream: 15 Mbit/s pictures (31 KiB each) and Opus
/// sound 100 times a second, handed out as the console's stream thread does.
async fn fanout_run(n: usize, viewers: usize, stalled: bool, secs: u64) -> FanRun {
    use crate::perf_probe::{client_runtime, p50_99_max, Window};
    let _turn = PARTY_TESTS.lock().await;
    let _live_turn = LIVE_TEST_LOCK.lock().await;
    fresh(3);
    let console = format!("10.77.1.{}", 10 + n);
    let console = console.as_str();
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let live = test_live::Session::start(console);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let (code, _) = set_room(console, serde_json::json!({"viewers": 4})).await;
    assert_eq!(code, StatusCode::OK);
    let before = live_heap_settled().await;
    let dev = |k: usize| format!("devF{:03}-{:08}", n % 1000, k);
    let mut sam = guest(&url, hello(&key, "Sam", &dev(99), false)).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut sam, "stage").await["player"], 2);
    let mut vs = Vec::new();
    for k in 0..viewers {
        let mut v = guest(&url, hello(&key, &format!("V{k}"), &dev(k), true)).await;
        assert_eq!(next(&mut v).await["stage"], "asking");
        allow_next(console, true).await;
        assert_eq!(next_with(&mut v, "stage").await["role"], "viewer");
        vs.push(v);
    }
    live.picture(&[0u8; 64], true);
    assert!(next_picture(&mut sam, Duration::from_secs(5)).await.is_some());
    for v in &mut vs {
        assert!(next_picture(v, Duration::from_secs(5)).await.is_some());
    }

    // The guests' pages read on a thread of their own, not counted as the engine's.
    let clients = client_runtime();
    let (got_tx, mut got_rx) = mpsc::unbounded_channel::<(usize, u64, Instant)>();
    let mut readers = Vec::new();
    let mut jammed = Vec::new();
    let all: Vec<Guest_> = std::iter::once(sam).chain(vs).collect();
    let last = all.len() - 1;
    for (i, mut ws) in all.into_iter().enumerate() {
        if stalled && i == last && i > 0 {
            jammed.push(ws);
            continue;
        }
        let tx = got_tx.clone();
        readers.push(clients.handle.spawn(async move {
            while let Some(Ok(m)) = ws.next().await {
                if let TMsg::Binary(b) = m {
                    if b.first() == Some(&1) && b.len() >= 9 {
                        let idx = u64::from_le_bytes(b[1..9].try_into().unwrap());
                        let _ = tx.send((i, idx, Instant::now()));
                    }
                }
            }
        }));
    }
    drop(got_tx);

    let frames = secs * 60;
    let mut sent_at: Vec<Option<Instant>> = vec![None; frames as usize];
    let mut au = vec![0x5au8; 31 * 1024];
    let opus = [0x11u8; 160];
    let mut held = 0i64;
    let w = Window::start();
    let start = tokio::time::Instant::now();
    for i in 0..frames {
        tokio::time::sleep_until(start + Duration::from_micros(i * 16_667)).await;
        au[..8].copy_from_slice(&(i + 1).to_le_bytes());
        sent_at[i as usize] = Some(Instant::now());
        // A keyframe when one was asked for (a player skipped ahead on a stalled machine waits
        // for one), as the console answers.
        live.picture(&au, live.took_key_ask());
        // The sound between two pictures (100 a second, as the console sends it).
        if i % 3 != 2 {
            live.send(4, &opus, false);
        }
        held = held.max(crate::perf_probe::live() - before);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let used = w.end();
    let mut player = Vec::new();
    let mut viewer_got = vec![0u64; viewers];
    while let Ok((i, idx, at)) = got_rx.try_recv() {
        if idx == 0 || idx > frames {
            continue;
        }
        if i == 0 {
            if let Some(t) = sent_at[idx as usize - 1] {
                player.push(at.saturating_duration_since(t));
            }
        } else {
            viewer_got[i - 1] += 1;
        }
    }
    let player_skipped = with_party(&host_key(console), |p| {
        p.guests
            .iter()
            .find(|g| !g.viewer())
            .map(|g| g.stats.skipped.load(Ordering::Relaxed))
            .unwrap_or(0)
    })
    .unwrap_or(0);
    for r in readers {
        r.abort();
    }
    drop(jammed);
    drop(clients);
    close_party(console);
    set_live(console, 0);
    drop(live);
    FanRun {
        viewers,
        stalled,
        frames,
        used,
        held,
        player_got: player.len() as u64,
        player: p50_99_max(&mut player),
        viewer_got,
        player_skipped,
    }
}

/// The table: per picture, the engine's processor time and heap allocations with 0, 1, 2 and 4
/// viewers and with 4 of which one is stalled, the heap held, and the player's delivery time
/// (handed to the stream until their page has it). Every viewer shares the picture's one buffer
/// (`Bytes`): what a viewer adds is its queue's slot and its connection's framing and write.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "about two minutes in real time; prints the table"]
async fn viewers_fanout_bench() {
    let var = |k: &str, d: u64| {
        std::env::var(k)
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(d)
    };
    let (secs, runs) = (var("FANOUT_SECS", 10), var("FANOUT_RUNS", 3));
    println!(
        "{:<9} {:>3} {:>10} {:>10} {:>10} {:>8} {:>26} {:>9} {:>7} viewers got",
        "viewers", "run", "cpu µs/pic", "allocs/pic", "kB al/pic", "held kB",
        "player p50 / p99 / max ms", "got/fed", "skipped"
    );
    let mut n = 0;
    for (viewers, stalled) in [(0, false), (1, false), (2, false), (4, false), (4, true)] {
        for run in 0..runs {
            n += 1;
            let r = fanout_run(n, viewers, stalled, secs).await;
            let per = |x: f64| x / r.frames as f64;
            let ms = |d: Duration| d.as_secs_f64() * 1000.0;
            println!(
                "{:<9} {:>3} {:>10.1} {:>10.1} {:>10.1} {:>8} {:>8.2} / {:>6.2} / {:>6.2} {:>9} {:>7} {:?}",
                format!("{}{}", r.viewers, if r.stalled { " (1 st)" } else { "" }),
                run,
                r.used.cpu.map_or(f64::NAN, |c| per(c.as_secs_f64() * 1e6)),
                per(r.used.allocs as f64),
                per(r.used.bytes as f64 / 1024.0),
                r.held / 1024,
                ms(r.player.0),
                ms(r.player.1),
                ms(r.player.2),
                format!("{}/{}", r.player_got, r.frames),
                r.player_skipped,
                r.viewer_got,
            );
        }
    }
}
