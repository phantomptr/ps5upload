// The CPU pager crashed consoles on 14.xx. Only the helper's GPU companion may decrypt there, and
// only those exact firmwares; an older helper must never receive a 14.xx decrypt request.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the CPU pager stays below 14; the GPU companion gates exact 14.x firmwares", () => {
  const c = read("payload/src/app_dump_self.c");
  const table = c.slice(c.indexOf("static intptr_t pagertab_offset("), c.indexOf("static int kaddr_ok"));
  const known = [...table.matchAll(/case 0x([0-9a-f]+):/gi)].map((m) => Number.parseInt(m[1], 16));
  assert.ok(known.length > 40, `only ${known.length} firmwares found`);
  assert.equal(Math.max(...known), 0x1360);

  const gpu = read("payload/include/gpudec.h");
  const wanted = [...gpu.matchAll(/fw == 0x(14[0-9a-f]{2})u/g)].map((m) => m[1]);
  assert.deepEqual(wanted, ["1400", "1410", "1420", "1422", "1423", "1440"]);
  assert.match(read("payload/src/lease_runtime.c"), /\\"gpu_decrypt\\":1/);

  const api = read("engine/crates/ps5upload-engine/src/app_dump_api.rs");
  assert.match(api, /fn helper_has_gpu_decrypt\(/);
  assert.match(api, /status_flag\(status\.get\("caps"\)[\s\S]{0,80}get\("gpu_decrypt"\)/);
  assert.match(api, /v\.as_u64\(\)\.is_some_and\(\|n\| n > 0\)/);
  assert.match(api, /may_decrypt_with_capability\(firmware, gpu_cap\)/);
  assert.match(api, /fn may_decrypt_to_computer\(/);

  const ui = read("client/src/screens/GameHub/DumpThisGame.tsx");
  assert.match(ui, /const GPU_DECRYPT_MINOR = \[0, 10, 20, 22, 23, 40\];/);
  assert.match(ui, /decryptUnsupported\(fw, toComputer\)/);
});
