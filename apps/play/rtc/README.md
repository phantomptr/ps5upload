# The app's WebRTC library (str0m as a static library)

PS5Upload Play joins a Play Room over the internet **by itself**, as a WebRTC data-channel peer,
with no PS5Upload engine at the guest's home (docs/ROUTES.md, "Internet, from this PS5"). This
folder is that peer: str0m 0.25 (the engine's WebRTC library, sans-IO), with the engine's
pure-Rust crypto, built for the console's CPU and ABI as a static library with a small C ABI
(`include/ps5rtc.h`). The app's side of it (sockets, clock, thread, STUN, the guest socket's
interface) is `src/net/rtc.cpp`; the hub signalling is `src/app/guest_rtc.cpp`.

How it is built:

- **The console:** `tools/build-in-container.sh` (`make -C apps/play`), with the nightly the Docker
  image pins (`docker/Dockerfile`), std rebuilt as below; then `tools/preflight.py` checks every
  import of the linked app against what the console has for it, on every build.
- **This computer (tests):** `make -C apps/play unit` builds it with the stable toolchain (the
  `host` profile) for the host tests, `play-cli` and the screen pictures, and runs `tests/loop.c`.

It started as a feasibility spike (2026-11-30); the findings below are that spike's, kept as the
record of why it is built this way. Nothing here has run on a console yet.

| Path | What |
|---|---|
| `src/lib.rs` | the C ABI (`include/ps5rtc.h`): a peer, its offer/answer, candidates, datagrams in and out, one reliable ordered channel |
| `src/crypto.rs` | the engine's `join_net/crypto.rs`, with the DTLS certificate made by hand on `p256` instead of rcgen-on-ring (no C at all) |
| `tests/loop.c` | two peers through the C ABI on an in-memory network: ICE, DTLS, SCTP, the `"join"` channel, a message each way, 64 MiB bulk (optionally with loss) |
| `ps5/link-check.sh` | builds the library for the console and links it around `tests/loop.c` with the app's link line (`apps/play/tools/build-in-container.sh`), then lists the imports, the raw-syscall check and TLS |
| `ps5/preflight.py` | each import of the linked ELF against libkernel's exports and the app's clean-room `libc.prx` (`tooling/native/runtime/api-surface.txt`, by NID); the app's build uses `tools/preflight.py`, the same check over the whole app |
| `ps5/unwind_stubs.c`, `ps5/ps5-pie-tls.ld` | only for the `std` variant (rustup's prebuilt standard library); the recommended `build-std` variant needs neither |
| `bench/` | AES-GCM and ChaCha20-Poly1305 throughput with the RustCrypto versions dimpl uses |

## Build and run

Needs rustup (stable, and nightly with `rust-src` for the console variant), an LLVM with
`clang`/`ld.lld`/`llvm-nm`/`llvm-objdump` on `PATH` (Homebrew's `llvm` and `lld` on macOS), and
the payload SDK at `PS5_PAYLOAD_SDK` (default `/opt/ps5-payload-sdk`; the app pins v0.42, this was
checked with the one in `/opt`). Keep the build out of the tree with `CARGO_TARGET_DIR`.

```sh
cd apps/play/rtc
export CARGO_TARGET_DIR=/tmp/ps5rtc-target

# On this computer: the C ABI end to end (0 and 2 % loss)
cargo build --release
cc -O2 -Iinclude tests/loop.c $CARGO_TARGET_DIR/release/libps5rtc.a -o $CARGO_TARGET_DIR/loop
$CARGO_TARGET_DIR/loop && $CARGO_TARGET_DIR/loop 2

# For the console (x86_64-unknown-freebsd stands in for the PS5's target)
rustup target add x86_64-unknown-freebsd
rustup component add rust-src --toolchain nightly
bash ps5/link-check.sh build-std        # recommended: emulated TLS, immediate-abort panics
python3 -I ps5/preflight.py $CARGO_TARGET_DIR/ps5-build-std/probe.elf \
    $CARGO_TARGET_DIR/build-std/x86_64-unknown-freebsd/release/libps5rtc.a
bash ps5/link-check.sh std              # the stable-toolchain variant, for comparison

# Cipher throughput
cargo run -p ps5rtc-bench --profile fast
```

## Target

There is no Rust target for the PS5. `x86_64-unknown-freebsd` is the stand-in: the console's
kernel is FreeBSD-derived, the SDK's `libc.a` is FreeBSD's, and every import it produces resolves
to libkernel or the app's `libc.prx` (below). Three things make it fit the app:

- **std rebuilt** (`-Z build-std=std,panic_abort`, nightly) with **emulated TLS**
  (`-Z tls-model=emulated`), the same scheme the app's C++ uses (`-femulated-tls`, the SDK
  `libc.a`'s `__emutls_get_address` over pthread keys). The prebuilt std uses native ELF TLS,
  which the app's linker layout (`tooling/native/ps5-pie.ld`) has no `PT_TLS` header for.
- **`-C panic=immediate-abort`**: no panic message, unwinder or backtrace code. With the prebuilt
  std these pull in `_Unwind_*`, `dl_iterate_phdr`, `getenv`, `realpath`, `getcwd`, and the SDK
  `libc.a`'s `mmap`, which is a raw `syscall` and fails the app's raw-syscall check.
- **Randomness from the app**: `getrandom`'s `custom` backend (`.cargo/config.toml`) calls
  `prtc_platform_random`, which the app implements with its `secure_random()` (kern.arandom via
  libkernel's `sysctl`, `src/net/tls.cpp`). FreeBSD's `getrandom(2)` is not in the SDK.

## Findings (2026-11-30, measured on an Apple-silicon Mac)

- Builds: the library builds for `x86_64-unknown-freebsd` with stable (prebuilt std) and with
  nightly build-std. str0m, dimpl (RustCrypto backend), p256/p384, x25519 are all pure Rust.
- Links with the app's link line and unmodified layout (`build-std`): **0 missing imports, no raw
  `syscall`, no TLS section**. The library's own imports, all present:
  - libkernel: `__error`, `_umtx_op`, `clock_gettime`, `pthread_getthreadid_np`,
    `pthread_key_create`, `pthread_key_delete`, `pthread_setspecific` (plus `pthread_once`,
    `pthread_getspecific` through emutls);
  - `libc.prx`: `abort`, `bcmp`, `calloc`, `free`, `log`, `malloc`, `memcmp`, `memcpy`, `memmove`,
    `memset`, `posix_memalign`, `pow`, `realloc`, `strerror_r`, `strlen`.
- The `std` (stable) variant links only with `ps5/unwind_stubs.c` and a `PT_TLS` layout, and still
  imports 7 symbols nothing provides (`_Unwind_Backtrace`, `_Unwind_GetIP`, `getcwd`, `getenv`,
  `realpath`, `kernel_mprotect`, and the probe's `__stderrp`) and has a raw `syscall` (`mmap`).
  Not usable as it is.
- Size added (build-std, fat LTO, panic abort; the linked probe minus an empty C main):

  | opt-level | .text | .rodata + .data.rel.ro + .data |
  |---|---|---|
  | `"z"` | 1.55 MB | 0.21 MB |
  | `"s"` (Cargo.toml) | 1.82 MB | 0.21 MB |
  | `3` | 2.65 MB | 0.21 MB |

  Largest parts at `"s"`: `combine` (str0m's SDP parser, ~450 KB), str0m (~330 KB), dimpl
  (~240 KB), sctp-proto (~120 KB), alloc/core (~230 KB).
- Through the C ABI on this computer: channel open after 6 ms (simulated 0.5 ms links); 64 MiB
  in 16 KiB messages (the channel's `DC_MAX`) at about 1 Gbit/s with **both** ends' work on one
  core; the same result with 2 % loss. The stream needs 15-25 Mbit/s.
- Ciphers (`bench/`, one Apple-silicon core, seal only): AES-128-GCM 28 Gbit/s on 1,200-byte
  records, AES-256-GCM 22 Gbit/s, ChaCha20-Poly1305 4.8 Gbit/s. The cipher is not where the time
  goes (SCTP and the copies are); a Zen 2 core at 3.5 GHz with AES-NI and PCLMULQDQ does AES-GCM
  in the same order of magnitude, so even a several-fold drop leaves the stream far below 1 %.
  Not measured on x86 here.

## The C alternative (not built)

A C stack against the same imports: an ICE agent (libjuice), DTLS 1.2 (mbedTLS), SCTP (usrsctp),
plus our own data-channel open message (DCEP) and SDP. Not tried, because the Rust build has no
blocker; on paper it costs more:

- The all-in-one C++ library over these needs C++ exceptions and RTTI; the app builds with
  `-fno-exceptions -fno-rtti`. So the pieces would be glued by hand.
- usrsctp starts its own timer thread unless run in its no-threads mode, carries a BSD network
  stack's worth of code (larger than sctp-proto), and needs its own port to the SDK's headers.
- libjuice wants to own the socket (fine, the app has BSD UDP sockets) but its SDP and
  fingerprint handling is not a full offer/answer: the SDP the engine and browsers expect would be
  ours to write and test.
- mbedTLS DTLS is mature and small, with entropy and timers as callbacks.
- Every piece is a new C dependency to pin and update, versus the engine's own WebRTC code.

## What only a console can tell

- That the app starts with the library linked (the preflight is necessary, not sufficient).
- `Instant::now()` (`clock_gettime(CLOCK_MONOTONIC)`), emutls over libkernel's pthread keys, and
  `_umtx_op` (std's mutexes; only reached under contention, and the library is single-threaded).
- That `posix_memalign` from `libc.prx` behaves (std's allocator uses it for alignment > 16).
- The AES-GCM rate on the Zen 2 core (expected near this Mac's: AES-NI and PCLMULQDQ are
  detected at run time by `cpufeatures` through `cpuid`, no system call), and the whole stack's
  rate next to the game stream's decoding.
- UDP from the app's socket to the internet: STUN, ICE with a browser and with the engine,
  through the home router; DTLS's certificate fingerprint checked against the invite's.
