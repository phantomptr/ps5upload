// Decrypting a dump crashed consoles on 14.xx. The helper, the engine (for older helpers) and the
// app must agree on the last firmware where it is tried.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("no part decrypts a dump above 13.60", () => {
  const c = read("payload/src/app_dump_self.c");
  const table = c.slice(c.indexOf("static intptr_t pagertab_offset("), c.indexOf("static int kaddr_ok"));
  const known = [...table.matchAll(/case 0x([0-9a-f]+):/gi)].map((m) => Number.parseInt(m[1], 16));
  assert.ok(known.length > 40, `only ${known.length} firmwares found`);
  assert.equal(Math.max(...known), 0x1360);

  assert.match(
    read("engine/crates/ps5upload-engine/src/app_dump_api.rs"),
    /fn may_decrypt_on\([\s\S]{0,120}?is_some_and\(\|f\| f < [\w:]*Firmware::new\(14, 0\)\)/,
  );
  assert.match(
    read("client/src/screens/GameHub/DumpThisGame.tsx"),
    /const LAST_DECRYPT_FW = \[13, 60\];/,
  );
});
