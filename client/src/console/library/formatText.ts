/** How a part is kept, in words ("Package", "Game folder"): the Library and the care views. */
import { t } from "../strings";
import type { Format } from "./group";

export function formatText(f: Format): string {
  switch (f) {
    case "folder":
      return t("cw_lib_kind_folder");
    case "pkg":
      return t("cw_lib_fmt_pkg");
    case "fpkg":
      return t("cw_lib_fake");
    case "exfat":
      return t("cw_lib_fmt_exfat");
    case "ffpkg":
      return t("cw_lib_fmt_ffpkg");
    case "ffpfs":
      return t("cw_lib_fmt_ffpfs");
    case "archive":
      return t("cw_lib_fmt_archive");
    default:
      return t("cw_lib_kind_image");
  }
}
