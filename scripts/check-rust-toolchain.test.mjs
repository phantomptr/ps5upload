import { test } from "node:test";
import assert from "node:assert/strict";

import { dockerRustVersions, toolchainChannel, workflowToolchains } from "./check-rust-toolchain.mjs";

test("reads the channel of rust-toolchain.toml", () => {
  assert.equal(toolchainChannel('# c\n[toolchain]\nchannel = "1.100.1"\ncomponents = ["clippy"]\n'), "1.100.1");
  assert.equal(toolchainChannel("[toolchain]\n"), null);
});

test("finds each dtolnay step's toolchain, and a step without one", () => {
  const wf = [
    "    steps:",
    "      - name: Install Rust",
    "        uses: dtolnay/rust-toolchain@abc # stable",
    "        with:",
    "          toolchain: 1.100.1 # rust-toolchain.toml",
    "          targets: x",
    "      - uses: dtolnay/rust-toolchain@abc",
    "        with:",
    "          toolchain: stable",
    "      - uses: dtolnay/rust-toolchain@abc",
    "      - name: next",
    "        with:",
    "          toolchain: not-this-step",
  ].join("\n");
  assert.deepEqual(workflowToolchains(wf), [
    { line: 3, toolchain: "1.100.1" },
    { line: 7, toolchain: "stable" },
    { line: 10, toolchain: null },
  ]);
});

test("reads FROM rust:<version> lines", () => {
  const df = "FROM rust:1.100.0-alpine3.24@sha256:00 AS builder\nFROM alpine:3\nFROM docker.io/library/rust:1.99-slim\n";
  assert.deepEqual(dockerRustVersions(df), [
    { line: 1, version: "1.100.0" },
    { line: 3, version: "1.99" },
  ]);
});
