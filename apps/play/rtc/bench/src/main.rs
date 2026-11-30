//! AEAD throughput on this computer, in the sizes the data channel's DTLS records come in
//! (about 1,200 bytes: one SCTP packet per record). A stand-in for the console's Zen 2 cores, which
//! have AES-NI, PCLMULQDQ and AVX2 like any x86-64 desktop of 2019 on.
//! Run: cargo run -p ps5rtc-bench --profile fast
//! SPDX-License-Identifier: GPL-3.0-or-later

use std::hint::black_box;
use std::time::Instant;

use aes_gcm::aead::{AeadInOut, KeyInit};
use aes_gcm::{Aes128Gcm, Aes256Gcm};
use chacha20poly1305::ChaCha20Poly1305;

fn run<C: AeadInOut + KeyInit>(name: &str, key: &[u8], size: usize) {
    let c = C::new_from_slice(key).unwrap();
    let nonce = aes_gcm::aead::Nonce::<C>::default();
    let mut buf = vec![0x5au8; size];
    let total: usize = 512 << 20;
    let n = total / size;
    let t = Instant::now();
    for _ in 0..n {
        let tag = c
            .encrypt_inout_detached(&nonce, b"aad-13-bytes!", (&mut buf[..]).into())
            .unwrap();
        black_box(&tag);
    }
    let s = t.elapsed().as_secs_f64();
    println!(
        "{name:<20} {size:>5} B records: {:>7.0} Mbit/s ({:.0} MiB/s) seal",
        (n * size) as f64 * 8.0 / s / 1e6,
        (n * size) as f64 / s / 1048576.0
    );
}

fn main() {
    println!(
        "target: {} {}",
        std::env::consts::ARCH,
        std::env::consts::OS
    );
    for size in [1200, 16384] {
        run::<Aes128Gcm>("AES-128-GCM", &[7; 16], size);
        run::<Aes256Gcm>("AES-256-GCM", &[7; 32], size);
        run::<ChaCha20Poly1305>("ChaCha20-Poly1305", &[7; 32], size);
    }
}
