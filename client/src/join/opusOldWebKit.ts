// The single-file pages' stand-in for lib/opusOldWebKit.ts (vite.pagePlugins.ts), whose decoder is
// too big for them: on iOS 14 theirs does not start, and the page says there is no sound.
export async function fitOldWebKit(): Promise<void> {}
