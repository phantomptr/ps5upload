import assert from "node:assert/strict";
import test from "node:test";
import {
  byCondition,
  changedRanges,
  dedupeBuilds,
  kindOf,
  logicalCommands,
  longerLimit,
  modulePath,
  neverFinished,
  nextestFilter,
  parseNextest,
  parseShard,
  parseVitestJson,
  phases,
  report,
  rounds,
  throttlePrefix,
  selftestCommands,
  sh,
  shardOf,
  skippedHere,
  Tally,
  touchesTestCode,
  verdict,
  withSanitizers,
} from "./stress-new-tests.mjs";

test("shards: every set runs in exactly one of them", () => {
  const sets = ["a", "b", "c", "d", "e"];
  const parts = ["1/2", "2/2"].map((s) => shardOf(sets, parseShard(s)));
  assert.deepEqual(parts, [["a", "c", "e"], ["b", "d"]]);
  assert.deepEqual(shardOf(sets, null), sets);
  for (const bad of ["0/2", "3/2", "2", "a/b", ""]) assert.equal(parseShard(bad), null);
});

test("kinds: payload self-tests, crate tests and sources, client unit tests", () => {
  assert.equal(kindOf("payload/tests/smbd_copy_selftest.c"), "c");
  assert.equal(kindOf("payload/tests/image_fixtures.h"), null);
  assert.equal(kindOf("payload/src/stream_relay.c"), null);
  assert.equal(kindOf("engine/crates/ps5upload-ctest/tests/readback.rs"), "rust");
  assert.equal(kindOf("engine/crates/ps5upload-engine/src/join_net.rs"), "rust");
  assert.equal(kindOf("client/src-tauri/src/agent_mcp.rs"), "rust");
  assert.equal(kindOf("engine/build.rs"), null);
  assert.equal(kindOf("client/src/lib/format.test.ts"), "vitest");
  assert.equal(kindOf("client/src/screens/Upload.test.tsx"), "vitest");
  assert.equal(kindOf("client/e2e/upload.spec.ts"), null);
  assert.equal(kindOf("scripts/ci-apt.test.mjs"), null);
});

test("module paths and nextest filters", () => {
  assert.equal(modulePath("src/lib.rs"), "");
  assert.equal(modulePath("src/join_net.rs"), "join_net");
  assert.equal(modulePath("src/server/mod.rs"), "server");
  assert.equal(modulePath("src/server/out.rs"), "server::out");
  assert.deepEqual(nextestFilter("tests/readback.rs"), { expr: "binary(readback)" });
  assert.ok(nextestFilter("tests/common/mod.rs").skip);
  assert.deepEqual(nextestFilter("src/bin/lab.rs"), { expr: "binary(lab)" });
  assert.deepEqual(nextestFilter("src/server/out.rs"), { expr: "kind(lib) & test(/^server::out::/)" });
  assert.deepEqual(nextestFilter("src/lib.rs"), { expr: "kind(lib) & test(/^tests::/)" });
  assert.deepEqual(nextestFilter("src/main.rs"), { expr: "kind(bin) & test(/^tests::/)" });
});

test("a source change counts only when it reaches the test code", () => {
  const diff = "diff --git a/x b/x\n@@ -3,2 +3,2 @@ fn a()\n-x\n+y\n@@ -20 +20,0 @@\n-gone\n";
  assert.deepEqual(changedRanges(diff), [
    { start: 3, end: 4 },
    { start: 20, end: 20 },
  ]);
  const src = `${"fn a() {}\n".repeat(10)}#[cfg(test)]\nmod tests {\n${"    #[test] fn t() {}\n".repeat(10)}}\n`;
  assert.equal(touchesTestCode("src/a.rs", src, [{ start: 3, end: 4 }]), false);
  assert.equal(touchesTestCode("src/a.rs", src, [{ start: 3, end: 4 }, { start: 14, end: 14 }]), true);
  assert.equal(touchesTestCode("src/a.rs", src, [{ start: 11, end: 11 }]), true);
  assert.equal(touchesTestCode("src/a.rs", "fn a() {}\n", [{ start: 1, end: 1 }]), false);
  assert.equal(touchesTestCode("src/a/tests.rs", "fn a() {}\n", [{ start: 1, end: 1 }]), true);
});

// Shaped like `make -n -o payload MAKE=: test-payload` (paths shortened).
const DRY = `echo "Running Stream & Install's USB relay self-test (host build, ASan + UBSan)..."
cc -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \\
		-Ipayload/include -o /w/payload/build/selftests/ps5upload-stream-relay-selftest \\
		payload/tests/stream_relay_selftest.c payload/src/stream_relay.c \\
		payload/installer/http_range.c payload/smb/smbd_json.c
perl /w/scripts/run-limited.pl 240 /w/payload/build/selftests/ps5upload-stream-relay-selftest
: -j10 -s -C tailnet SAN=1 lib
mkdir -p /w/payload/build/selftests/ps5upload-cdb
cc -O2 -Wall -Wextra -Werror -pthread -Ipayload/include -Itailnet/include \\
		-o /w/payload/build/selftests/ps5upload-tailnet-node-selftest \\
		payload/tests/tailnet_node_selftest.c tailnet/build/asan/libtailnet.a
perl /w/scripts/run-limited.pl 240 /w/payload/build/selftests/ps5upload-tailnet-node-selftest
cc -O2 -Wall -Wextra -Werror -pthread -Ipayload/include \\
		-o /w/payload/build/selftests/ps5upload-usbnet-tcp-selftest payload/tests/usbnet_tcp_selftest.c
perl /w/scripts/run-limited.pl 240 /w/payload/build/selftests/ps5upload-usbnet-tcp-selftest off
perl /w/scripts/run-limited.pl 240 /w/payload/build/selftests/ps5upload-usbnet-tcp-selftest on
echo "✓ /w/payload/build/selftests/ps5upload-usbnet-tcp-selftest passed"
: --no-print-directory /w/payload/build/selftests/bearssl/libbearssl.a
cc -O2 -Wall -Wextra -Werror -Ipayload/smb \\
		-o /w/payload/build/selftests/ps5upload-ftpfs-selftest payload/tests/ftpfs_selftest.c \\
		payload/smb/nio.c /w/payload/build/selftests/bearssl/libbearssl.a
perl /w/scripts/run-limited.pl 240 /w/payload/build/selftests/ps5upload-ftpfs-selftest
`;

test("the Makefile's commands for one self-test: builds, runs, and what they need first", () => {
  const cmds = logicalCommands(DRY);
  const relay = selftestCommands(cmds, "payload/tests/stream_relay_selftest.c");
  assert.equal(relay.builds.length, 1);
  assert.deepEqual(relay.runs, ["perl /w/scripts/run-limited.pl 240 /w/payload/build/selftests/ps5upload-stream-relay-selftest"]);
  assert.deepEqual(relay.preps, ["mkdir -p /w/payload/build/selftests/ps5upload-cdb"]);

  // A sub-make that only checks needs the PS5 SDK, and nothing is built from it.
  const checked = logicalCommands(`: --no-print-directory -C payload/smb frame-check\n${DRY}`);
  assert.deepEqual(selftestCommands(checked, "payload/tests/ftpfs_selftest.c").preps, selftestCommands(cmds, "payload/tests/ftpfs_selftest.c").preps);

  const node = selftestCommands(cmds, "payload/tests/tailnet_node_selftest.c");
  assert.deepEqual(node.preps, ["make -j10 -s -C tailnet SAN=1 lib", "mkdir -p /w/payload/build/selftests/ps5upload-cdb"]);

  // a library the build links is made first (a fresh CI checkout has none)
  const ftp = selftestCommands(cmds, "payload/tests/ftpfs_selftest.c");
  assert.deepEqual(ftp.preps, [
    "mkdir -p /w/payload/build/selftests/ps5upload-cdb",
    "make --no-print-directory /w/payload/build/selftests/bearssl/libbearssl.a",
  ]);
  assert.deepEqual(relay.preps, ["mkdir -p /w/payload/build/selftests/ps5upload-cdb"], "no library for a build that links none");

  // an object the build links is compiled again, or the test runs against an older one
  const objs = ["cc -O2 -c -o /w/b/k.o p/kernel.c", "cc -O2 -c -o /w/b/other.o p/other.c", "cc -O2 -o /w/b/t payload/tests/k_selftest.c /w/b/k.o", "/w/b/t"];
  assert.deepEqual(selftestCommands(objs, "payload/tests/k_selftest.c").preps, ["cc -O2 -c -o /w/b/k.o p/kernel.c"]);

  const usb = selftestCommands(cmds, "payload/tests/usbnet_tcp_selftest.c");
  assert.equal(usb.runs.length, 2, "both modes, and not the echo naming the binary");

  assert.deepEqual(selftestCommands(cmds, "payload/tests/missing_selftest.c"), { builds: [], runs: [], preps: ["mkdir -p /w/payload/build/selftests/ps5upload-cdb"] });
});

test("a self-test this system can't run is told from one the Makefile lacks", () => {
  const cmds = [": -O2 -o /w/b/t payload/tests/bsd_selftest.c", ": /w/b/t"];
  assert.equal(skippedHere(cmds, "payload/tests/bsd_selftest.c"), true);
  assert.equal(skippedHere(cmds, "payload/tests/missing_selftest.c"), false);
});

test("sanitizers are added only to a build without its own", () => {
  assert.equal(
    withSanitizers("cc -O2 -Wall -o x t.c"),
    "cc -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -O2 -Wall -o x t.c",
  );
  assert.equal(withSanitizers("clang-18 -O2 -o x t.c").startsWith("clang-18 -g -fsanitize=address"), true);
  const tsan = "cc -O1 -fsanitize=thread -o x t.c";
  assert.equal(withSanitizers(tsan), tsan);
});

test("the plain and ASan builds of one test, both sanitized, run once", () => {
  const plain = withSanitizers("cc -O2 -Wall -o /s/copy-selftest t.c a.c");
  const asan = withSanitizers("cc -O2 -Wall -o /s/copy-asan-selftest t.c a.c");
  const other = "cc -O2 -Wall -DX -o /s/copy-x-selftest t.c a.c";
  const runs = ["perl r.pl 240 /s/copy-selftest", "perl r.pl 240 /s/copy-asan-selftest", "perl r.pl 240 /s/copy-x-selftest"];
  assert.deepEqual(dedupeBuilds([plain, asan, other], runs), {
    builds: [plain, other],
    runs: ["perl r.pl 240 /s/copy-selftest", "perl r.pl 240 /s/copy-x-selftest"],
  });
});

test("tallies and verdicts: ok, FLAKY, FAILS, split by condition", () => {
  const t = new Tally();
  const cond = (i) => (i < 4 ? "quiet" : i < 7 ? "busy" : "slow");
  for (let i = 0; i < 10; i++) t.add("steady", true, cond(i));
  for (let i = 0; i < 10; i++) t.add("flaky", !(i === 7 || i === 9), cond(i));
  for (let i = 0; i < 4; i++) t.add("broken", false, "quiet");
  assert.equal(verdict(t.tests.get("steady")), "ok");
  assert.equal(verdict(t.tests.get("broken")), "FAILS");
  const f = t.tests.get("flaky");
  assert.equal(verdict(f), "FLAKY");
  assert.equal(byCondition(f), "quiet 0/4, busy 0/3, slow 2/3");
});

test("runs split over the conditions, the later ones taking the rest", () => {
  assert.deepEqual(phases(["quiet", "busy", "slow"], 20), [
    { condition: "quiet", runs: 6 },
    { condition: "busy", runs: 7 },
    { condition: "slow", runs: 7 },
  ]);
  assert.deepEqual(phases(["quiet", "busy", "slow"], 1), [{ condition: "slow", runs: 1 }]);
  assert.deepEqual(phases(["busy"], 5), [{ condition: "busy", runs: 5 }]);
  assert.deepEqual(phases(["quiet", "slow"], 4), [
    { condition: "quiet", runs: 2 },
    { condition: "slow", runs: 2 },
  ]);
});

test("a slow run: background QoS on macOS, two CPUs at nice 10 on Linux", () => {
  const all = () => true;
  assert.deepEqual(throttlePrefix("darwin", all, 10), ["taskpolicy", "-b"]);
  assert.deepEqual(throttlePrefix("linux", all, 4), ["taskset", "-c", "0,1", "nice", "-n", "10"]);
  assert.deepEqual(throttlePrefix("linux", all, 2), ["nice", "-n", "10"]);
  assert.deepEqual(throttlePrefix("linux", (c) => c === "nice", 8), ["nice", "-n", "10"]);
  assert.deepEqual(throttlePrefix("win32", () => false, 8), []);
});

test("nextest status lines", () => {
  const out = `────────────
 Nextest run ID 55eac4b6 with nextest profile: default
    Starting 3 tests across 1 binary
        PASS [   0.930s] ps5upload-ctest::readback the_setting_off_sends_no_flag
        FAIL [   6.756s] (2/3) ps5upload-ctest::readback a_console_that_reads_back_slower
     SIGABRT [   0.100s] ps5upload-engine join_net::tests::reconnects
  stdout ───
    FAIL something unrelated
────────────
     Summary [   6.758s] 3 tests run: 1 passed, 2 failed, 0 skipped`;
  assert.deepEqual(parseNextest(out), [
    { name: "ps5upload-ctest::readback the_setting_off_sends_no_flag", passed: true },
    { name: "ps5upload-ctest::readback a_console_that_reads_back_slower", passed: false },
    { name: "ps5upload-engine join_net::tests::reconnects", passed: false },
  ]);
});

test("vitest JSON report", () => {
  const json = {
    testResults: [
      {
        name: "/repo/client/src/a.test.ts",
        status: "failed",
        assertionResults: [
          { fullName: "a works", status: "passed" },
          { fullName: "a times out", status: "failed" },
          { fullName: "a later", status: "skipped" },
        ],
      },
      { name: "/repo/client/src/b.test.ts", status: "failed", assertionResults: [] },
    ],
  };
  assert.deepEqual(parseVitestJson(json, "/repo/client"), [
    { name: "src/a.test.ts > a works", passed: true },
    { name: "src/a.test.ts > a times out", passed: false },
    { name: "src/b.test.ts (the file)", passed: false },
  ]);
});

test("a slow run gets a longer hang limit", () => {
  assert.equal(longerLimit("perl /w/scripts/run-limited.pl 240 /w/bin on", 5), "perl /w/scripts/run-limited.pl 1200 /w/bin on");
  assert.equal(longerLimit("/w/bin", 5), "/w/bin");
});

// A run the set's time budget cut off is killed here (timedOut: a round cut off, not counted); a
// test that exits 128 on its own is not (13.1.0: the smbd copy self-test, 220 s at background QoS,
// was counted FLAKY when the slow phase's budget ran out under it).
test("a run killed at the time budget is told apart from one that failed", () => {
  const cut = sh("sleep 5", { timeoutSec: 1 });
  assert.equal(cut.timedOut, true);
  const own = sh("exit 128", { timeoutSec: 10 });
  assert.equal(own.timedOut, false);
  assert.equal(own.code, 128);
});

// A self-test that hangs is killed at the time limit in every round, so nothing is ever counted:
// the job used to end "no new or changed tests to stress" with exit 0.
test("a set whose every round is cut off fails the gate", () => {
  const opts = { load: ["quiet", "slow"], runs: 4, budget: 600, loadProcs: 1 };
  const hung = rounds("payload/tests/x_selftest.c", opts, () => "cut");
  assert.deepEqual({ finished: hung.finished, cut: hung.cut }, { finished: 0, cut: 2 });
  const problem = neverFinished("payload/tests/x_selftest.c", hung, opts.budget);
  assert.match(problem, /no run finished/);
  assert.equal(report(new Tally(), [problem], hung.notes), 1);
});

test("a set cut off after a finished round, or with nothing to run, is not a failure", () => {
  const opts = { load: ["quiet"], runs: 3, budget: 600, loadProcs: 1 };
  let n = 0;
  const late = rounds("x", opts, () => (n++ === 0 ? undefined : "cut"));
  assert.deepEqual({ finished: late.finished, cut: late.cut }, { finished: 1, cut: 1 });
  assert.equal(neverFinished("x", late, opts.budget), null);
  assert.deepEqual(late.notes, ["x: quiet runs stopped at 1 of 3 (time budget)"]);
  // "stop": the filter matched no tests. Its own note says so; it is not a hang.
  const empty = rounds("x", opts, () => "stop");
  assert.equal(neverFinished("x", empty, opts.budget), null);
  assert.equal(report(new Tally(), [], empty.notes), 0);
});
