#!/usr/bin/env node
// Verifies the release files produced by .github/workflows/custom-release.yml before they
// are published: the real PS5 helper (plus the payload and installer gzip resources the
// Windows client embeds), the NSIS installer, and the portable Windows zip. No dependencies;
// the Windows job, the payload job and the release job all run this same script.
//
//   node scripts/release/custom-verify-artifacts.mjs --version 14.0.14-alist.1 \
//     --payload-dir dist-payload --windows-dir dist
//
// --windows-dir may be omitted to check only the payload artifacts. Exit status 0 means every
// check passed; any missing file or malformed artifact is a non-zero exit with a clear error.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";

const MAX_GZIP_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;
// Same semver shape scripts/update-version.js accepts.
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9._-]+)?$/;

function fail(message) {
  throw new Error(message);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readArtifact(path, label) {
  let info;
  try {
    info = statSync(path);
  } catch {
    fail(`${label}: missing file ${path}`);
  }
  if (!info.isFile()) fail(`${label}: not a regular file: ${path}`);
  const bytes = readFileSync(path);
  if (bytes.length === 0) fail(`${label}: file is empty: ${path}`);
  return bytes;
}

// The PS5 payloads are ELF64 little-endian x86-64 PIE images loaded directly by the console's
// ELF loader: no PT_INTERP, an executable PT_LOAD mapping containing e_entry, no debug-stripped
// requirement here. The helper additionally carries the 'PS5UPLOAD_HELPER_VERSION=<v>;' marker
// that make check-helper-version also checks, so a stale or stub helper cannot slip through.
function verifyElf(bytes, label, { minBytes, requireVersionMarker = false, version = "" }) {
  if (bytes.length < 64) fail(`${label}: too small to be ELF (${bytes.length} bytes)`);
  if (!bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    fail(`${label}: missing ELF magic`);
  }
  if (bytes[4] !== 2) fail(`${label}: not ELF64 (EI_CLASS=${bytes[4]})`);
  if (bytes[5] !== 1) fail(`${label}: not little-endian (EI_DATA=${bytes[5]})`);
  if (bytes[6] !== 1) fail(`${label}: unexpected ELF identification version (${bytes[6]})`);

  const type = bytes.readUInt16LE(16);
  const machine = bytes.readUInt16LE(18);
  const entry = bytes.readBigUInt64LE(24);
  if (type !== 3) fail(`${label}: e_type is ${type}, expected ET_DYN (3)`);
  if (machine !== 62) fail(`${label}: e_machine is ${machine}, expected EM_X86_64 (62)`);

  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  const phnum = bytes.readUInt16LE(56);
  if (!Number.isSafeInteger(phoff) || phoff <= 0) fail(`${label}: invalid e_phoff`);
  if (phentsize !== 56) fail(`${label}: e_phentsize is ${phentsize}, expected 56`);
  if (phnum < 1) fail(`${label}: no program headers`);
  if (phoff + phentsize * phnum > bytes.length) fail(`${label}: program headers run past EOF`);

  let loadSegments = 0;
  let executableLoad = false;
  let entryInExecutableSegment = false;
  let hasInterp = false;
  let hasDynamic = false;
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    const pType = bytes.readUInt32LE(p);
    const pFlags = bytes.readUInt32LE(p + 4);
    const pOffset = Number(bytes.readBigUInt64LE(p + 8));
    const pVaddr = Number(bytes.readBigUInt64LE(p + 16));
    const pFilesz = Number(bytes.readBigUInt64LE(p + 32));
    const pMemsz = Number(bytes.readBigUInt64LE(p + 40));
    const fields = [pOffset, pVaddr, pFilesz, pMemsz];
    if (!fields.every((n) => Number.isSafeInteger(n) && n >= 0)) {
      fail(`${label}: non-representable program-header field at index ${i}`);
    }
    if (pFilesz > 0 && pOffset + pFilesz > bytes.length) {
      fail(`${label}: program header ${i} maps bytes past EOF`);
    }
    if (pType === 3) hasInterp = true; // PT_INTERP
    if (pType === 2) hasDynamic = true; // PT_DYNAMIC
    if (pType === 1) {
      loadSegments++;
      if ((pFlags & 1) !== 0 && pFilesz > 0) {
        executableLoad = true;
        const e = Number(entry);
        if (Number.isSafeInteger(e) && e >= pVaddr && e < pVaddr + pMemsz) {
          entryInExecutableSegment = true;
        }
      }
    }
  }
  if (hasInterp) fail(`${label}: has PT_INTERP; a PS5 payload must be self-contained`);
  if (!executableLoad) fail(`${label}: no executable PT_LOAD segment`);
  if (!entryInExecutableSegment) {
    fail(`${label}: e_entry 0x${entry.toString(16)} is outside every executable PT_LOAD`);
  }
  if (!hasDynamic) fail(`${label}: no PT_DYNAMIC segment`);
  if (bytes.length < minBytes) {
    fail(`${label}: only ${bytes.length} bytes; expected at least ${minBytes} (stub or truncated?)`);
  }
  if (requireVersionMarker) {
    const marker = Buffer.from(`PS5UPLOAD_HELPER_VERSION=${version};`, "ascii");
    if (!bytes.includes(marker)) {
      fail(`${label}: missing version marker ${marker.toString("ascii")}`);
    }
  }
  return {
    format: "ELF64 little-endian x86-64 ET_DYN (no PT_INTERP)",
    bytes: bytes.length,
    entry: `0x${entry.toString(16)}`,
    loadSegments,
    sha256: sha256(bytes),
  };
}

function verifyPe(bytes, label, { minBytes, x64 = false, gui = false }) {
  if (bytes.length < 0x40) fail(`${label}: too small to be a PE image`);
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) fail(`${label}: missing MZ header`);
  const peOffset = bytes.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 24 > bytes.length) fail(`${label}: invalid e_lfanew`);
  if (bytes.toString("latin1", peOffset, peOffset + 4) !== "PE\0\0") {
    fail(`${label}: missing PE signature`);
  }
  const machine = bytes.readUInt16LE(peOffset + 4);
  const sectionCount = bytes.readUInt16LE(peOffset + 6);
  const optionalSize = bytes.readUInt16LE(peOffset + 20);
  const optional = peOffset + 24;
  if (optionalSize < 96 || optional + optionalSize > bytes.length) {
    fail(`${label}: invalid PE optional-header size ${optionalSize}`);
  }
  const magic = bytes.readUInt16LE(optional);
  if (magic !== 0x10b && magic !== 0x20b) fail(`${label}: unknown PE optional-header magic 0x${magic.toString(16)}`);
  const pe32Plus = magic === 0x20b;
  if (x64 && (machine !== 0x8664 || !pe32Plus)) {
    fail(`${label}: not a Windows x64 PE32+ image (machine=0x${machine.toString(16)}, magic=0x${magic.toString(16)})`);
  }
  if (sectionCount < 1) fail(`${label}: PE image has no sections`);
  const subsystem = bytes.readUInt16LE(optional + 68);
  if (gui && subsystem !== 2) fail(`${label}: PE subsystem is ${subsystem}, expected Windows GUI (2)`);
  if (bytes.length < minBytes) {
    fail(`${label}: only ${bytes.length} bytes; expected at least ${minBytes}`);
  }
  const machineName = machine === 0x8664 ? "x86-64" : machine === 0x14c ? "x86" : `0x${machine.toString(16)}`;
  return {
    format: `${pe32Plus ? "PE32+" : "PE32"} ${machineName}, subsystem ${subsystem}, ${sectionCount} section(s)`,
    bytes: bytes.length,
    sha256: sha256(bytes),
  };
}

// Minimal ZIP reader (stored/deflated entries, no encryption, no ZIP64). The release zip is
// produced by Windows PowerShell's Compress-Archive and only holds PS5Upload.exe and LICENSE.
function readZipEntries(bytes, label) {
  if (bytes.length < 22) fail(`${label}: too small to be a ZIP archive`);
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail(`${label}: no ZIP end-of-central-directory record`);
  const disk = bytes.readUInt16LE(eocd + 4);
  const cdDisk = bytes.readUInt16LE(eocd + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocd + 8);
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== entryCount) {
    fail(`${label}: multi-disk ZIP archives are not supported`);
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    fail(`${label}: ZIP64 archives are not supported`);
  }
  if (cdOffset + cdSize > eocd) fail(`${label}: central directory runs past EOCD`);

  const files = new Map();
  let p = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > bytes.length || bytes.readUInt32LE(p) !== 0x02014b50) {
      fail(`${label}: bad central-directory entry ${i}`);
    }
    const flags = bytes.readUInt16LE(p + 8);
    const method = bytes.readUInt16LE(p + 10);
    const crc = bytes.readUInt32LE(p + 16);
    const compressedSize = bytes.readUInt32LE(p + 20);
    const uncompressedSize = bytes.readUInt32LE(p + 24);
    const nameLength = bytes.readUInt16LE(p + 28);
    const extraLength = bytes.readUInt16LE(p + 30);
    const commentLength = bytes.readUInt16LE(p + 32);
    const localOffset = bytes.readUInt32LE(p + 42);
    if (p + 46 + nameLength + extraLength + commentLength > bytes.length) {
      fail(`${label}: truncated central-directory entry ${i}`);
    }
    const name = bytes.toString("utf8", p + 46, p + 46 + nameLength).replaceAll("\\", "/");
    p += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue; // optional directory entry
    if ((flags & 1) !== 0) fail(`${label}: entry ${name} is encrypted`);
    if (method !== 0 && method !== 8) fail(`${label}: entry ${name} uses unsupported compression ${method}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      fail(`${label}: entry ${name} requires ZIP64`);
    }
    if (files.has(name)) fail(`${label}: duplicate entry ${name}`);
    if (compressedSize > MAX_ZIP_ENTRY_BYTES || uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      fail(`${label}: entry ${name} is unreasonably large`);
    }
    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) {
      fail(`${label}: bad local header for ${name}`);
    }
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.length) fail(`${label}: entry ${name} data runs past EOF`);
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    let data;
    try {
      data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } catch (error) {
      fail(`${label}: cannot decompress ${name}: ${error.message}`);
    }
    if (data.length !== uncompressedSize) {
      fail(`${label}: entry ${name} inflated to ${data.length} bytes, expected ${uncompressedSize}`);
    }
    if (typeof zlib.crc32 === "function" && (zlib.crc32(data) >>> 0) !== crc) {
      fail(`${label}: entry ${name} CRC32 mismatch`);
    }
    files.set(name, data);
  }
  if (p !== cdOffset + cdSize) fail(`${label}: central-directory size mismatch`);
  return files;
}

function verifyPayload(payloadDir, version) {
  const helperPath = join(payloadDir, `ps5upload-${version}.elf`);
  const helper = readArtifact(helperPath, "PS5 helper ELF");
  const helperInfo = verifyElf(helper, helperPath, {
    minBytes: 1024 * 1024,
    requireVersionMarker: true,
    version,
  });
  console.log(`[verify] PS5 helper: ${JSON.stringify(helperInfo)}`);

  const helperGzPath = join(payloadDir, "ps5upload.elf.gz");
  const helperGz = readArtifact(helperGzPath, "PS5 helper gzip");
  let helperFromGzip;
  try {
    helperFromGzip = zlib.gunzipSync(helperGz, { maxOutputLength: MAX_GZIP_BYTES });
  } catch (error) {
    fail(`PS5 helper gzip: gunzip failed: ${error.message}`);
  }
  if (helperFromGzip.length !== helper.length || !helperFromGzip.equals(helper)) {
    fail("PS5 helper gzip: payload/ps5upload.elf.gz does not decompress to the published helper ELF");
  }
  console.log(`[verify] PS5 helper gzip: OK, identical ELF (${helperGz.length} bytes compressed, sha256 ${sha256(helperGz)})`);

  const installerGzPath = join(payloadDir, "ps5upload-installer.elf.gz");
  const installerGz = readArtifact(installerGzPath, "PS5 installer gzip");
  let installer;
  try {
    installer = zlib.gunzipSync(installerGz, { maxOutputLength: MAX_GZIP_BYTES });
  } catch (error) {
    fail(`PS5 installer gzip: gunzip failed: ${error.message}`);
  }
  const installerInfo = verifyElf(installer, `${installerGzPath} (decompressed)`, {
    minBytes: 32 * 1024,
  });
  console.log(`[verify] PS5 installer (embedded resource): ${JSON.stringify(installerInfo)}`);
}

function verifyWindows(windowsDir, version) {
  const setupName = `PS5Upload-${version}-win-x64-setup.exe`;
  const zipName = `PS5Upload-${version}-win-x64.zip`;

  const setupPath = join(windowsDir, setupName);
  const setup = readArtifact(setupPath, "Windows installer");
  const setupInfo = verifyPe(setup, setupPath, { minBytes: 5 * 1024 * 1024, gui: true });
  // Nullsoft's installer stub is PE32 x86 even for an x64 payload. Requiring the 32-bit
  // stub catches accidentally publishing the raw x86-64 portable exe as the installer.
  if (!setupInfo.format.startsWith("PE32 x86,")) {
    fail(`${setupPath}: expected a 32-bit PE32 NSIS installer stub, got ${setupInfo.format}`);
  }
  const nsisMarker = setup.includes(Buffer.from("Nullsoft", "latin1"));
  if (!nsisMarker) {
    fail(`${setupPath}: missing Nullsoft NSIS stub marker`);
  }
  console.log(`[verify] Windows installer: ${JSON.stringify({ ...setupInfo, nsisMarker })}`);

  const zipPath = join(windowsDir, zipName);
  const zip = readArtifact(zipPath, "Windows portable zip");
  const entries = readZipEntries(zip, zipPath);
  const names = [...entries.keys()].sort();
  const expected = ["LICENSE", "PS5Upload.exe"];
  if (names.length !== expected.length || names.some((name, i) => name !== expected[i])) {
    fail(`${zipPath}: entries are [${names.join(", ")}], expected exactly [${expected.join(", ")}]`);
  }
  const exe = entries.get("PS5Upload.exe");
  const exeInfo = verifyPe(exe, `${zipPath}:PS5Upload.exe`, {
    minBytes: 5 * 1024 * 1024,
    x64: true,
    gui: true,
  });
  const license = entries.get("LICENSE");
  if (!license.toString("utf8").includes("GNU GENERAL PUBLIC LICENSE")) {
    fail(`${zipPath}:LICENSE: does not contain the GPL license text`);
  }
  console.log(`[verify] Windows portable zip: OK, entries [${names.join(", ")}], ${zip.length} bytes, sha256 ${sha256(zip)}`);
  console.log(`[verify] Windows portable app: ${JSON.stringify(exeInfo)}`);
}

function parseArgs(argv) {
  const options = new Map();
  const known = new Set(["--version", "--payload-dir", "--windows-dir"]);
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!known.has(flag)) fail(`unknown option: ${flag}`);
    if (value === undefined || value.startsWith("--")) fail(`option ${flag} needs a value`);
    if (options.has(flag)) fail(`option ${flag} was given twice`);
    options.set(flag, value);
  }
  const version = options.get("--version");
  const payloadDir = options.get("--payload-dir");
  if (!version || !VERSION_RE.test(version)) {
    fail(`--version must be a version such as 14.0.10-alist.1 (got ${JSON.stringify(version ?? "")})`);
  }
  if (!payloadDir) fail("--payload-dir is required");
  return { version, payloadDir, windowsDir: options.get("--windows-dir") };
}

try {
  const { version, payloadDir, windowsDir } = parseArgs(process.argv.slice(2));
  verifyPayload(payloadDir, version);
  if (windowsDir) verifyWindows(windowsDir, version);
  console.log(`[verify] OK${windowsDir ? "" : " (payload only)"}: version ${version}`);
} catch (error) {
  console.error(`[verify] FAIL: ${error.message}`);
  process.exitCode = 1;
}
