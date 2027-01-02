// What the single-file pages get in place of lib/opusPlainWasm.ts (vite.pagePlugins.ts), which is
// too big for them: nothing to compile, so on iOS 14 the sound's decoder fails and the page says so.
export const OPUS_PLAIN_WASM = "";
