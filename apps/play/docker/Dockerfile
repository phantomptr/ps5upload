# PS5Upload Play - Linux build image (also used on macOS hosts through Docker).
# SPDX-License-Identifier: GPL-3.0-or-later
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
        clang-18 lld-18 llvm-18 make python3 python3-numpy python3-pil python3-fonttools \
        zlib1g-dev unzip zip wget ca-certificates binutils git librsvg2-bin \
    && rm -rf /var/lib/apt/lists/*
ENV PATH=/usr/lib/llvm-18/bin:$PATH
# Cargo links its build scripts with `cc`.
RUN ln -s /usr/bin/clang-18 /usr/local/bin/cc
# Rust for the app's WebRTC library (rtc/, docs/ROUTES.md): a pinned nightly, because the console
# build rebuilds the standard library (build-std) with emulated TLS and immediate-abort panics.
# rustup checks every toolchain part it downloads against the release's own hashes.
ARG RUST_NIGHTLY=nightly-2026-11-29
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
# rustup's installer itself, by version and SHA-256 (<url>.sha256 beside each file). To update: change
# the version here and both hashes.
ARG RUSTUP_VERSION=1.29.4
RUN set -eu; \
    case "$(uname -m)" in \
        x86_64) t=x86_64-unknown-linux-gnu; h=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13 ;; \
        aarch64) t=aarch64-unknown-linux-gnu; h=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125 ;; \
        *) echo "no pinned rustup for $(uname -m)" >&2; exit 1 ;; \
    esac; \
    wget -qO /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/$t/rustup-init"; \
    echo "$h  /tmp/rustup-init" | sha256sum --check --strict; \
    chmod +x /tmp/rustup-init; \
    /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "$RUST_NIGHTLY" \
        --component rust-src; \
    rm /tmp/rustup-init; chmod -R a+rwX /opt/rustup /opt/cargo; \
    rustc -V; cargo -V
WORKDIR /work
