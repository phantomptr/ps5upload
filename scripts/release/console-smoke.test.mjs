import assert from "node:assert/strict";
import test from "node:test";
import { containerPath, crashLines, instanceId, newLogLines, pkgCntOffset, pkgTitleId, writableMount } from "./console-smoke.mjs";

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

test("a PS5 package (\\x7FFIH) is read through the CNT it embeds; a CNT package is read where it is", () => {
  // Every PS5 package starts \x7FFIH (the 13.1.0 hardware test's FAKE99270 and a real PPSA fPKG):
  // read as CNT it was "not a package" and the Stream & Install step could never run.
  const fih = Buffer.alloc(0x80);
  fih.writeUInt32BE(0x7f464948, 0);
  fih.writeBigUInt64LE(0x10128n, 0x58);
  assert.equal(pkgCntOffset(fih), 0x10128);
  assert.equal(pkgTitleId(fih), null); // its own head names nothing
  assert.equal(pkgCntOffset(pkgHead("UP9000-PPSA01234_00-SMOKETESTPACKAGE")), 0);
  const zero = Buffer.from(fih);
  zero.writeBigUInt64LE(0n, 0x58);
  assert.equal(pkgCntOffset(zero), null);
  assert.equal(pkgCntOffset(Buffer.alloc(0x80)), null);
  assert.equal(pkgCntOffset(fih.subarray(0, 0x20)), null);
});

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

test("a Docker Desktop /host_mnt folder is the same folder on this Mac", () => {
  const mounts = [{ Type: "bind", Source: "/host_mnt/Users/u/Downloads", Destination: "/pkgs/Downloads" }];
  assert.deepEqual(writableMount(mounts, (p) => p === "/Users/u/Downloads"), { host: "/Users/u/Downloads", engine: "/pkgs/Downloads" });
  assert.equal(writableMount([{ Type: "bind", Source: "/host_mntx/a", Destination: "/b" }], (p) => p === "x/a"), null);
});
