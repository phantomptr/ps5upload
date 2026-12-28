// Part of the page itself, not a file to load: that load failed on a Mac and left a question mark
// where the logo belongs (#1394). A copy of public/logo-square.png, the tab's icon.
import logo from "../assets/logo.png?inline";

/**
 * The app's mark: the same square logo the installer and the window use.
 * Decorative wherever it sits beside the name, so hidden from assistive tech.
 */
export function AppLogo({ size = 32, className = "" }: { size?: number; className?: string }) {
  return (
    <img
      src={logo}
      alt=""
      width={size}
      height={size}
      className={`shrink-0 rounded-[28%] shadow-sm ${className}`}
      style={{ width: size, height: size }}
    />
  );
}
