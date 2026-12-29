// Decodes one PS5 screenshot off the page (lib/captureView.ts): a 4K picture takes a second or
// two, and the page ends a decoder that a damaged file sends into a loop. jxrlib runs here as
// WebAssembly (the npm package jpegxr), so a file that breaks it ends this worker and not the app.

import jpegxr from "jpegxr";

import { jxrToRgba } from "./jxrPicture";

interface Scope {
  onmessage: ((e: MessageEvent<ArrayBuffer>) => void) | null;
  postMessage(m: unknown, transfer?: Transferable[]): void;
}
const scope = self as unknown as Scope;

scope.onmessage = async (e) => {
  try {
    const image = (await jpegxr()).decode(new Uint8Array(e.data));
    const rgba = jxrToRgba(image);
    scope.postMessage({ width: image.width, height: image.height, rgba }, [rgba.buffer]);
  } catch (err) {
    scope.postMessage({ error: String(err) });
  }
};
