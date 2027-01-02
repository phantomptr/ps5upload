// What opus-decoder needs on Safari before 15 (iOS 14). The single-file pages have no room for it
// and get join/opusOldWebKit.ts instead (vite.pagePlugins.ts).

/** A function with one instruction of each kind the package's WebAssembly needs and the first
 *  version has not: a data count, memory.copy, i32.extend8_s, i32.trunc_sat_f32_s. */
const NEWER_WASM = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, // header
  1, 4, 1, 0x60, 0, 0, // type: () -> ()
  3, 2, 1, 0, // one function
  5, 3, 1, 0, 1, // one page of memory
  0x0c, 1, 0, // data count
  0x0a, 0x1a, 1, 0x18, 0, // its code
  0x41, 0, 0x41, 0, 0x41, 0, 0xfc, 0x0a, 0, 0, // memory.copy
  0x41, 0, 0xc0, 0x1a, // i32.extend8_s
  0x43, 0, 0, 0, 0, 0xfc, 0, 0x1a, // i32.trunc_sat_f32_s
  0x0b,
]);

/** libopus in the first version of WebAssembly, for Safari before 15 (iOS 14). */
async function plainWasm(): Promise<WebAssembly.Module> {
  const { OPUS_PLAIN_WASM } = await import("./opusPlainWasm");
  return WebAssembly.compile(Uint8Array.from(atob(OPUS_PLAIN_WASM), (c) => c.charCodeAt(0)));
}

/** Gives the package what this system can run, where that is not its own. Without it the package
 *  never gets ready and never says so. */
export async function fitOldWebKit(decoder: unknown): Promise<void> {
  if (WebAssembly.validate(NEWER_WASM)) return;
  // The package takes its module from this property, which its types leave out.
  (decoder as { module?: WebAssembly.Module }).module = await plainWasm();
  // It also makes 64-bit views of its memory, which it never reads.
  const g = globalThis as unknown as Record<string, unknown>;
  for (const view of ["BigInt64Array", "BigUint64Array"]) g[view] ??= Float64Array;
}
