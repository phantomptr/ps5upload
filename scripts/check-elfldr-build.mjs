#!/usr/bin/env node
// third_party/elfldr/elfldr-ps5.elf is a stored binary that the app sends to consoles. This builds
// it again from the sources beside it and compares what the two are made of:
//
//   - the programs inside (elfldr-ps5.elf carries bootstrap.elf, which carries socksrv.elf);
//   - for each: the strings, the libraries it needs, the symbols it imports and exports, and the
//     startup code its entry point leads to.
//
//   node scripts/check-elfldr-build.mjs                 build in a temporary folder and compare
//   node scripts/check-elfldr-build.mjs <fresh.elf>     compare with a build made elsewhere
//
// Not a byte comparison: the machine code follows the compiler, the SDK and our startup code
// (payload/third_party/sdk-crt), which are newer than the stored file, and the build's date and
// time are among the strings. So a changed number in the sources is not seen here.
//
// Needs the PS5 SDK (PS5_PAYLOAD_SDK, default /opt/ps5-payload-sdk). The stored file is never written.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STORED = path.join(repoRoot, "third_party/elfldr/elfldr-ps5.elf");

const MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); // ELF, 64-bit, little endian, version 1
const DATE = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{4}$/;
const TIME = /^\d\d:\d\d:\d\d$/;

const cstr = (b, at) => b.toString("latin1", at, b.indexOf(0, at));

/** Sections of the ELF at the start of `b`, by name, and where the file ends. */
function sections(b) {
  if (!b.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a 64-bit ELF");
  const shoff = Number(b.readBigUInt64LE(0x28));
  const count = b.readUInt16LE(0x3c);
  const raw = Array.from({ length: count }, (_, i) => {
    const o = shoff + 64 * i;
    return {
      name: b.readUInt32LE(o),
      type: b.readUInt32LE(o + 4),
      flags: Number(b.readBigUInt64LE(o + 8)),
      addr: Number(b.readBigUInt64LE(o + 16)),
      off: Number(b.readBigUInt64LE(o + 24)),
      size: Number(b.readBigUInt64LE(o + 32)),
    };
  });
  const names = raw[b.readUInt16LE(0x3e)];
  return { list: raw.map((s) => ({ ...s, name: cstr(b, names.off + s.name) })), end: shoff + 64 * count };
}

/**
 * What an ELF is made of, and the same of every ELF in its read-only data:
 * [{strings, needed, imports, exports, entry}], the outer one first.
 */
export function describeElf(b) {
  const { list } = sections(b);
  const get = (name) => list.find((s) => s.name === name);
  const bytes = (s) => b.subarray(s.off, s.off + s.size);

  const dynstr = get(".dynstr");
  const needed = [];
  const dynamic = bytes(get(".dynamic"));
  for (let o = 0; o + 16 <= dynamic.length; o += 16) {
    if (dynamic.readBigUInt64LE(o) === 1n) needed.push(cstr(b, dynstr.off + Number(dynamic.readBigUInt64LE(o + 8))));
  }
  const imports = [];
  const exports = [];
  const dynsym = bytes(get(".dynsym"));
  for (let o = 24; o + 24 <= dynsym.length; o += 24) {
    const name = cstr(b, dynstr.off + dynsym.readUInt32LE(o));
    (dynsym.readUInt16LE(o + 6) === 0 ? imports : exports).push(name);
  }

  // The first instructions at the entry point, without the addresses in them: where the code lies
  // changes with the compiler. _start.S: mov [rip+x],rsp; and rsp,-16; call __crt_start.
  const entryAddr = Number(b.readBigUInt64LE(0x18));
  const text = list.find((s) => (s.flags & 4) !== 0 && entryAddr >= s.addr && entryAddr < s.addr + s.size);
  let entry = "outside the code";
  if (text) {
    const e = Buffer.from(b.subarray(text.off + entryAddr - text.addr).subarray(0, 12));
    e.fill(0, 3, 7);
    entry = e.toString("hex");
  }

  const strings = [];
  const inner = [];
  for (const s of list) {
    // Data that is loaded, not run, and not the linker's own tables.
    if (s.type !== 1 || (s.flags & 2) === 0 || (s.flags & 4) !== 0 || s.name.startsWith(".eh_frame")) continue;
    let rest = bytes(s);
    for (let at = rest.indexOf(MAGIC); at >= 0; at = rest.indexOf(MAGIC)) {
      const { end } = sections(rest.subarray(at));
      inner.push(...describeElf(rest.subarray(at, at + end)));
      rest = Buffer.concat([rest.subarray(0, at), Buffer.alloc(1), rest.subarray(at + end)]);
    }
    for (const [, t] of rest.toString("latin1").matchAll(/([\t\n\r\x20-\x7e]{4,})\0/g)) {
      strings.push(DATE.test(t) ? "<build date>" : TIME.test(t) ? "<build time>" : t);
    }
  }
  return [{ strings: strings.sort(), needed, imports: imports.sort(), exports: exports.sort(), entry }, ...inner];
}

/** The items of `a` that `b` has fewer of. */
function minus(a, b) {
  const left = new Map();
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1);
  return a.filter((x) => {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    return n === 0;
  });
}

const PROGRAMS = ["elfldr-ps5.elf", "bootstrap.elf", "socksrv.elf"];

/** What differs between a stored and a fresh build, one line each; empty when they match. */
export function compareElfs(stored, fresh) {
  const a = describeElf(stored);
  const b = describeElf(fresh);
  if (a.length !== b.length) return [`the stored file holds ${a.length} programs, a fresh build ${b.length}`];
  const out = [];
  a.forEach((was, i) => {
    const name = PROGRAMS[i] ?? `program ${i + 1}`;
    const now = b[i];
    for (const [key, what] of [
      ["strings", "string"],
      ["needed", "library"],
      ["imports", "import"],
      ["exports", "export"],
    ]) {
      let gone = minus(was[key], now[key]);
      let come = minus(now[key], was[key]);
      if (key === "strings") {
        // Up to 3 printable bytes of a number that happens to lie before a string read as part of it.
        const same = (x, y) => Math.abs(x.length - y.length) <= 3 && (x.endsWith(y) || y.endsWith(x));
        const glued = (x, others) => others.some((y) => same(x, y));
        [gone, come] = [gone.filter((x) => !glued(x, come)), come.filter((x) => !glued(x, gone))];
      }
      for (const x of gone) out.push(`${name}: only the stored file has the ${what} ${JSON.stringify(x)}`);
      for (const x of come) out.push(`${name}: only a fresh build has the ${what} ${JSON.stringify(x)}`);
    }
    if (was.entry !== now.entry) out.push(`${name}: the entry point leads to other code (${was.entry}, fresh ${now.entry})`);
  });
  return out;
}

/** Builds third_party/elfldr in a temporary folder and returns the file's bytes. */
function build() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "elfldr-build-"));
  try {
    // The same relative places as in the repository: its Makefile includes ../../payload/sdk-crt.mk.
    for (const p of ["third_party/elfldr", "payload/sdk-crt.mk", "payload/third_party/sdk-crt"]) {
      fs.cpSync(path.join(repoRoot, p), path.join(dir, p), {
        recursive: true,
        filter: (src) => !/\.(elf|o)$|sdk-crt[\\/]build$/.test(src),
      });
    }
    const elfldr = path.join(dir, "third_party/elfldr");
    const r = spawnSync("make", ["-C", elfldr], {
      encoding: "utf8",
      env: { ...process.env, PS5_PAYLOAD_SDK: process.env.PS5_PAYLOAD_SDK || "/opt/ps5-payload-sdk", MAKEFLAGS: "" },
    });
    if (r.status !== 0) {
      process.stderr.write(`${r.stdout ?? ""}${r.stderr ?? r.error}\nERROR: third_party/elfldr does not build\n`);
      process.exit(1);
    }
    return fs.readFileSync(path.join(elfldr, "elfldr-ps5.elf"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fresh = process.argv[2] ? fs.readFileSync(process.argv[2]) : build();
  const diffs = compareElfs(fs.readFileSync(STORED), fresh);
  if (diffs.length) {
    for (const d of diffs) console.error(d);
    console.error(
      "ERROR: third_party/elfldr/elfldr-ps5.elf is not what its sources build. If the sources were changed on " +
        "purpose: make elfldr, try the new file on a PS5, then commit it with them.",
    );
    process.exit(1);
  }
  console.log("✓ check-elfldr: the stored elfldr-ps5.elf has the strings, symbols and entry points of a fresh build");
}
