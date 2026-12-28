import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { compareElfs, describeElf } from "./check-elfldr-build.mjs";

const stored = fs.readFileSync(path.join(import.meta.dirname, "../third_party/elfldr/elfldr-ps5.elf"));

/** The stored file with the first `from` after `after` replaced by `to` of the same length. */
function changed(from, to, after = 0) {
  assert.equal(from.length, to.length);
  const b = Buffer.from(stored);
  const at = b.indexOf(from, after, "latin1");
  assert.ok(at >= 0, `${from} is not in the stored file`);
  b.write(to, at, "latin1");
  return b;
}

test("the stored file holds its three programs, and is the same as itself", () => {
  const all = describeElf(stored);
  assert.equal(all.length, 3);
  for (const p of all) {
    assert.ok(p.imports.includes("sceKernelSendNotificationRequest"));
    assert.ok(p.needed.includes("libkernel_web.sprx"));
    assert.match(p.entry, /^488925000000004883e4f0e8$/);
  }
  // Only the innermost one serves the loader port.
  assert.deepEqual(all.map((p) => p.imports.includes("accept")), [false, false, true]);
  assert.deepEqual(compareElfs(stored, stored), []);
});

test("another build date and time is not a difference", () => {
  const { strings } = describeElf(stored)[2];
  assert.ok(strings.includes("<build date>") && strings.includes("<build time>"));
  const date = /[A-Z][a-z]{2} [ \d]\d 20\d\d(?=\0)/.exec(stored.toString("latin1"))[0];
  assert.deepEqual(compareElfs(stored, changed(date, "Jan  1 2030")), []);
});

test("a changed string in any of the programs is a difference", () => {
  assert.match(compareElfs(stored, changed("Bootstrapping elfldr.elf...", "Bootstrapping elfldr.elf!!!"))[0], /^elfldr-ps5\.elf: .*Bootstrapping/);
  assert.match(compareElfs(stored, changed("Spawning elfldr.elf...", "Spawning elfldr.elf!!!"))[0], /^bootstrap\.elf: .*Spawning/);
  const diffs = compareElfs(stored, changed("Unknown payload format", "Unknown payload FORMAT"));
  assert.match(diffs[0], /^socksrv\.elf: only the stored file has the string/);
  assert.match(diffs[1], /^socksrv\.elf: only a fresh build has the string/);
});

test("a changed import is a difference", () => {
  // The outer program's symbol names: the last ones in the file.
  const names = stored.lastIndexOf("\0rfork_thread\0");
  assert.deepEqual(compareElfs(stored, changed("\0rfork_thread\0", "\0rfork_threax\0", names)), [
    'elfldr-ps5.elf: only the stored file has the import "rfork_thread"',
    'elfldr-ps5.elf: only a fresh build has the import "rfork_threax"',
  ]);
});

test("an entry point that leads elsewhere is a difference", () => {
  const b = Buffer.from(stored);
  b.writeBigUInt64LE(b.readBigUInt64LE(0x18) + 16n, 0x18);
  assert.match(compareElfs(stored, b).join("\n"), /^elfldr-ps5\.elf: the entry point leads to other code/);
});
