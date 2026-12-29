// The npm package jpegxr (BSD-3-Clause) has no types of its own.
declare module "jpegxr" {
  import type { JxrImage } from "./lib/jxrPicture";
  /** Compiles the decoder; one instance decodes any number of pictures. */
  export default function jpegxr(): Promise<{ decode(bytes: Uint8Array): JxrImage }>;
}
