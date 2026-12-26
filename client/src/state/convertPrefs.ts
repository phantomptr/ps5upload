import { create } from "zustand";

import type { FfpfscLevel, FpkgCompression, ImageFormat } from "../api/fpkg";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { registerSettingReload } from "../lib/liveSettings";
import { parseOutputPlace, type OutputPlace } from "../lib/outputPlace";

/**
 * What Convert remembers between sessions, per viewer: where packages go and how hard to
 * compress them. Reads and writes never throw (the browser build may deny storage), and a
 * remembered folder is kept as-is even if it has since gone away: the engine's check says so.
 */
const KEY_DIR = "ps5upload.convert.output_dir";
const KEY_PLACE = "ps5upload.convert.output_place";
const KEY_LEVEL = "ps5upload.convert.compression";
const KEY_VERIFY_CHUNK = "ps5upload.convert.verify_chunk_kib";
const KEY_FULL_VERIFY = "ps5upload.convert.full_verify";
const KEY_NAME_LIKE_SOURCE = "ps5upload.convert.name_like_source";
const KEY_ADD_AMPR_EMU = "ps5upload.convert.add_ampr_emu";
const KEY_AMPR_EMU_BUILD = "ps5upload.convert.ampr_emu_build";
const KEY_MAKE = "ps5upload.convert.make";
const KEY_IMAGE_FORMAT = "ps5upload.convert.image_format";
const KEY_IMAGE_COMPRESS = "ps5upload.convert.image_compress";
const KEY_IMAGE_LEVEL = "ps5upload.convert.image_level";
const KEY_ZSTD_RUNTIME = "ps5upload.convert.zstd_runtime";
const KEY_SERVER_DIR = "ps5upload.convert.server_dir";
const KEY_WORK_DIR = "ps5upload.convert.work_dir";
const IMAGE_LEVELS: readonly FfpfscLevel[] = ["fast", "balanced", "smallest"];
const IMAGE_FORMATS: readonly ImageFormat[] = ["ffpkg", "exfat", "ffpfs"];
const LEVELS: readonly FpkgCompression[] = ["stored", "fast", "balanced", "smallest"];
/** How much of a file a game image's read-back check reads per call, in KiB. The engine
 *  takes 1024 to 65536; these are the choices offered. */
export const VERIFY_CHUNK_KIB: readonly number[] = [1024, 4096, 8192, 16384, 32768];
/** The fastest in measurement (reading plus hashing on all cores), and the engine's own
 *  default. */
export const DEFAULT_VERIFY_CHUNK_KIB = 8192;

/** What Convert makes: a package, a game image, or a plain game folder (from an image or a
 *  debug-key package). */
export type MakeKind = "pkg" | "image" | "folder";

interface ConvertPrefs {
  outputDir: string;
  /** Where a build writes and checks before the result goes to the Output folder (on the
   *  engine's computer). Empty: everything happens in the Output folder. */
  workDir: string;
  setWorkDir: (dir: string) => void;
  /** In the Output folder (the default), or next to each game's own source. */
  outputPlace: OutputPlace;
  setOutputPlace: (place: OutputPlace) => void;
  compression: FpkgCompression;
  /** A game image's read-back check: KiB per read. */
  verifyChunkKib: number;
  /** Re-read every byte of the output to check it. Off (the default) is the fast check:
   *  structure, small files and a random sample. */
  fullVerify: boolean;
  /** Add ampr_emu to a libSceAmpr game with no emulator (on unless turned off). */
  addAmprEmu: boolean;
  /** Which emulator goes in: drakmor's ampr_emu, or quer3q's ampr-emu-ng. */
  amprEmuBuild: AmprEmuBuild;
  /** What Convert makes, and which image: remembered so leaving the screen mid-build and
   *  coming back shows the build that is running, not the default. */
  make: MakeKind;
  imageFormat: ImageFormat;
  imageCompress: boolean;
  /** How hard a compressed image (.ffpfsc) is compressed. */
  imageLevel: FfpfscLevel;
  setMake: (m: MakeKind) => void;
  /** Shows `m` as what is being made without remembering it: a one-off run (the Workshop's
   *  Convert to folder) or the build that is running, never the user's own choice. */
  showMake: (m: MakeKind) => void;
  /** Back to the user's own choice after `showMake`. */
  showRememberedMake: () => void;
  /** Shows this image choice for now without remembering it (one action's preset). */
  showImageChoice: (format: ImageFormat, compress: boolean) => void;
  setImageLevel: (level: FfpfscLevel) => void;
  setImageChoice: (format: ImageFormat, compress: boolean) => void;
  setOutputDir: (dir: string) => void;
  setCompression: (c: FpkgCompression) => void;
  setVerifyChunkKib: (kib: number) => void;
  setFullVerify: (full: boolean) => void;
  /** A package is named like its source; off (the default), after the game's content ID. */
  nameLikeSource: boolean;
  setNameLikeSource: (on: boolean) => void;
  setAddAmprEmu: (on: boolean) => void;
  setAmprEmuBuild: (build: AmprEmuBuild) => void;
  /** Which ampr-emu-ng goes into a zstd-packed game: the newest release (checked against the
   *  digest GitHub publishes for it) or the tested one. */
  zstdRuntime: ZstdRuntime;
  setZstdRuntime: (runtime: ZstdRuntime) => void;
  /** Save to: a server: the folder chosen there, as a `remote://<connection>/<folder>` path;
   *  "" when none is chosen yet. */
  serverDir: string;
  setServerDir: (dir: string) => void;
}

/** A remembered server folder: only a `remote://` path counts. */
export function parseServerDir(v: string | null): string {
  return v && v.startsWith("remote://") ? v : "";
}

export type ZstdRuntime = "latest" | "pinned";

export function parseZstdRuntime(v: string | null): ZstdRuntime {
  return v === "pinned" ? v : "latest";
}

function storedLevel(): FpkgCompression {
  const v = safeGetItem(KEY_LEVEL);
  return LEVELS.includes(v as FpkgCompression) ? (v as FpkgCompression) : "balanced";
}

export function parseVerifyChunkKib(v: string | null): number {
  const n = Number(v);
  return VERIFY_CHUNK_KIB.includes(n) ? n : DEFAULT_VERIFY_CHUNK_KIB;
}

export type AmprEmuBuild = "ampr_emu" | "ampr-emu-ng";

export function parseAmprEmuBuild(v: string | null): AmprEmuBuild {
  return v === "ampr-emu-ng" ? v : "ampr_emu";
}

export function parseFullVerify(v: string | null): boolean {
  return v === "1";
}

export function parseMake(v: string | null): MakeKind {
  return v === "image" || v === "folder" ? v : "pkg";
}

export function parseImageLevel(v: string | null): FfpfscLevel {
  return IMAGE_LEVELS.includes(v as FfpfscLevel) ? (v as FfpfscLevel) : "balanced";
}

export function parseImageFormat(v: string | null): ImageFormat {
  return IMAGE_FORMATS.includes(v as ImageFormat) ? (v as ImageFormat) : "ffpkg";
}

export const useConvertPrefs = create<ConvertPrefs>((set) => ({
  outputDir: safeGetItem(KEY_DIR) ?? "",
  workDir: safeGetItem(KEY_WORK_DIR) ?? "",
  setWorkDir: (dir) => {
    safeSetItem(KEY_WORK_DIR, dir);
    set({ workDir: dir });
  },
  outputPlace: parseOutputPlace(safeGetItem(KEY_PLACE)),
  setOutputPlace: (place) => {
    const v = parseOutputPlace(place);
    safeSetItem(KEY_PLACE, v);
    set({ outputPlace: v });
  },
  compression: storedLevel(),
  verifyChunkKib: parseVerifyChunkKib(safeGetItem(KEY_VERIFY_CHUNK)),
  fullVerify: parseFullVerify(safeGetItem(KEY_FULL_VERIFY)),
  nameLikeSource: safeGetItem(KEY_NAME_LIKE_SOURCE) === "1",
  addAmprEmu: safeGetItem(KEY_ADD_AMPR_EMU) !== "0",
  amprEmuBuild: parseAmprEmuBuild(safeGetItem(KEY_AMPR_EMU_BUILD)),
  make: parseMake(safeGetItem(KEY_MAKE)),
  imageFormat: parseImageFormat(safeGetItem(KEY_IMAGE_FORMAT)),
  imageCompress: safeGetItem(KEY_IMAGE_COMPRESS) === "1",
  imageLevel: parseImageLevel(safeGetItem(KEY_IMAGE_LEVEL)),
  setImageLevel: (level) => {
    const v = IMAGE_LEVELS.includes(level) ? level : "balanced";
    safeSetItem(KEY_IMAGE_LEVEL, v);
    set({ imageLevel: v });
  },
  setMake: (m) => {
    safeSetItem(KEY_MAKE, m);
    set({ make: m });
  },
  showMake: (m) => set({ make: m }),
  showRememberedMake: () => set({ make: parseMake(safeGetItem(KEY_MAKE)) }),
  showImageChoice: (format, compress) => set({ imageFormat: format, imageCompress: compress }),
  setImageChoice: (format, compress) => {
    safeSetItem(KEY_IMAGE_FORMAT, format);
    safeSetItem(KEY_IMAGE_COMPRESS, compress ? "1" : "0");
    set({ imageFormat: format, imageCompress: compress });
  },
  setOutputDir: (dir) => {
    safeSetItem(KEY_DIR, dir);
    // #780: choosing an Output folder means outputs go there. With "next to its source" still
    // on, the folder picked was silently ignored and everything landed beside the input.
    if (dir.trim()) {
      safeSetItem(KEY_PLACE, "folder");
      set({ outputDir: dir, outputPlace: "folder" });
      return;
    }
    set({ outputDir: dir });
  },
  setCompression: (c) => {
    safeSetItem(KEY_LEVEL, c);
    set({ compression: c });
  },
  setVerifyChunkKib: (kib) => {
    const v = VERIFY_CHUNK_KIB.includes(kib) ? kib : DEFAULT_VERIFY_CHUNK_KIB;
    safeSetItem(KEY_VERIFY_CHUNK, String(v));
    set({ verifyChunkKib: v });
  },
  setFullVerify: (full) => {
    safeSetItem(KEY_FULL_VERIFY, full ? "1" : "0");
    set({ fullVerify: full });
  },
  setNameLikeSource: (on) => {
    safeSetItem(KEY_NAME_LIKE_SOURCE, on ? "1" : "0");
    set({ nameLikeSource: on });
  },
  setAmprEmuBuild: (build) => {
    safeSetItem(KEY_AMPR_EMU_BUILD, build);
    set({ amprEmuBuild: build });
  },
  setAddAmprEmu: (on) => {
    safeSetItem(KEY_ADD_AMPR_EMU, on ? "1" : "0");
    set({ addAmprEmu: on });
  },
  zstdRuntime: parseZstdRuntime(safeGetItem(KEY_ZSTD_RUNTIME)),
  setZstdRuntime: (runtime) => {
    const v = parseZstdRuntime(runtime);
    safeSetItem(KEY_ZSTD_RUNTIME, v);
    set({ zstdRuntime: v });
  },
  serverDir: parseServerDir(safeGetItem(KEY_SERVER_DIR)),
  setServerDir: (dir) => {
    const v = parseServerDir(dir);
    safeSetItem(KEY_SERVER_DIR, v);
    set({ serverDir: v });
  },
}));

// A change synced from another device shows at once (lib/liveSettings).
registerSettingReload(
  [KEY_DIR, KEY_WORK_DIR, KEY_PLACE, KEY_VERIFY_CHUNK, KEY_FULL_VERIFY, KEY_ADD_AMPR_EMU, KEY_AMPR_EMU_BUILD, KEY_MAKE, KEY_IMAGE_FORMAT, KEY_IMAGE_COMPRESS, KEY_IMAGE_LEVEL, KEY_ZSTD_RUNTIME, KEY_SERVER_DIR, "ps5upload.convert.compression"],
  () =>
    useConvertPrefs.setState({
      outputDir: safeGetItem(KEY_DIR) ?? "",
      workDir: safeGetItem(KEY_WORK_DIR) ?? "",
      outputPlace: parseOutputPlace(safeGetItem(KEY_PLACE)),
      compression: storedLevel(),
      verifyChunkKib: parseVerifyChunkKib(safeGetItem(KEY_VERIFY_CHUNK)),
      fullVerify: parseFullVerify(safeGetItem(KEY_FULL_VERIFY)),
      nameLikeSource: safeGetItem(KEY_NAME_LIKE_SOURCE) === "1",
      addAmprEmu: safeGetItem(KEY_ADD_AMPR_EMU) !== "0",
      amprEmuBuild: parseAmprEmuBuild(safeGetItem(KEY_AMPR_EMU_BUILD)),
      make: parseMake(safeGetItem(KEY_MAKE)),
      imageFormat: parseImageFormat(safeGetItem(KEY_IMAGE_FORMAT)),
      imageCompress: safeGetItem(KEY_IMAGE_COMPRESS) === "1",
      imageLevel: parseImageLevel(safeGetItem(KEY_IMAGE_LEVEL)),
      zstdRuntime: parseZstdRuntime(safeGetItem(KEY_ZSTD_RUNTIME)),
      serverDir: parseServerDir(safeGetItem(KEY_SERVER_DIR)),
    }),
);

/** The work folder to send with a build, or undefined when blank. */
export function workDirPref(): string | undefined {
  const dir = useConvertPrefs.getState().workDir.trim();
  return dir || undefined;
}
