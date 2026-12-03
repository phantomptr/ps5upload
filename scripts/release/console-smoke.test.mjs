import assert from "node:assert/strict";
import test from "node:test";
import { containerPath, crashLines, instanceId, newLogLines, pkgTitleId, writableMount } from "./console-smoke.mjs";

test("instance ids are read exactly, not as a rounded JS number", () => {
  const text = '{"command_count":1,"instance_id":7715003458366010123,"version":"13.0.22"}';
  assert.equal(instanceId(text), "7715003458366010123");
  assert.notEqual(String(JSON.parse(text).instance_id), "7715003458366010123");
  assert.equal(instanceId("{}"), null);
});

test("new console log lines: what the second read has that the first did not", () => {
  const before = "a\nb\nc\n";
  const after = "b\nc\nd\n[fatal] signal 11 while serving frame 42\n";
  assert.deepEqual(newLogLines(before, after), ["d", "[fatal] signal 11 while serving frame 42"]);
});

test("crash signatures", () => {
  const lines = [
    "[fatal] signal 11 while serving frame 42",
    "[payload2] reaping crashed prior instance pid=812",
    "pid 812 (eboot.bin), jid 0, uid 0: exited on signal 11 (core dumped)",
    "pid 90 (SceShellUI), jid 0, uid 0: exited on signal 9",
    "panic: page fault",
    "Fatal trap 12: page fault while in kernel mode",
    "[readback] 3 files checked",
    "uploaded file signal.bin",
  ];
  const hits = crashLines(lines).map((h) => h.why);
  assert.deepEqual(hits, [
    "the helper died on a signal",
    "a helper instance had crashed",
    "a process was killed by a crash signal",
    "kernel panic",
    "kernel fatal trap",
  ]);
});

const pkgHead = (contentId) => {
  const b = Buffer.alloc(0x80);
  b.writeUInt32BE(0x7f434e54, 0);
  b.write(contentId, 0x40, "latin1");
  return b;
};

test("package title ids: PS5 and PS4 told apart, anything else is not a package", () => {
  assert.equal(pkgTitleId(pkgHead("UP9000-PPSA01234_00-SMOKETESTPACKAGE")), "PPSA01234");
  assert.equal(pkgTitleId(pkgHead("IV0000-CUSA99263_00-HELLOWORLD000000")), "CUSA99263");
  assert.equal(pkgTitleId(Buffer.alloc(0x80)), null);
  assert.equal(pkgTitleId(Buffer.alloc(8)), null);
});

const mounts = [
  { Type: "volume", Source: "/var/lib/docker/volumes/data/_data", Destination: "/data" },
  { Type: "bind", Source: "/home/u/Downloads", Destination: "/pkgs/Downloads" },
  { Type: "bind", Source: "/home/u/payloads/", Destination: "/pkgs/payloads" },
];

test("host paths through the container's bind mounts", () => {
  assert.equal(containerPath(mounts, "/home/u/Downloads/test.pkg"), "/pkgs/Downloads/test.pkg");
  assert.equal(containerPath(mounts, "/home/u/payloads/a/b.pkg"), "/pkgs/payloads/a/b.pkg");
  assert.equal(containerPath(mounts, "/home/u/DownloadsX/test.pkg"), null);
  assert.equal(containerPath(mounts, "/var/lib/docker/volumes/data/_data/x"), null, "volumes are not host folders");
});

test("the first bind mount this machine can write", () => {
  assert.deepEqual(writableMount(mounts, (p) => p.includes("payloads")), { host: "/home/u/payloads/", engine: "/pkgs/payloads" });
  assert.equal(writableMount(mounts, () => false), null);
});
