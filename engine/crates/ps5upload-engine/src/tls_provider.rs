//! The cryptography behind every TLS connection the engine makes or serves.

/// rustls on ring. rustls 0.23.48 marks ring deprecated because it has no post-quantum key
/// exchange; the replacement (aws-lc-rs) needs cmake and a C toolchain on every platform we build
/// for, and having both in one binary makes rustls's default provider ambiguous. One place, so the
/// day it changes it changes once.
#[allow(deprecated)]
pub(crate) fn ring() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}
