// The game's picture as a real full-screen <video> (a Tesla hides its bars for a playing video, not
// for a page). The picture is usually a <video> already (trackPlayer.ts); one drawn on a canvas
// (pad/watchPlayer) is shown through a <video> fed by the canvas itself (captureStream), only
// while this is on: no copy through JavaScript, no buffering, so next to no added delay. Only the
// picture shows then; the controller and the keyboard play on, since they are the page's.

type FsVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

/** The element showing the picture now, within the player's element. */
export function pictureElement(root: ParentNode): HTMLVideoElement | HTMLCanvasElement | null {
  const shown = (el: HTMLElement) => !el.closest('[style*="display: none"]') && el.getClientRects().length > 0;
  const video = [...root.querySelectorAll<HTMLVideoElement>("video")].find(shown);
  if (video) return video;
  return [...root.querySelectorAll<HTMLCanvasElement>("canvas")].find(shown) ?? null;
}

export interface VideoFull {
  /** Out of full screen, everything as it was. Safe to call twice. */
  exit: () => Promise<void>;
}

/**
 * Asks for the picture's full screen; call it in a tap. Rejects when there is no picture, or the
 * browser refuses. `onExit`: it ended, whoever ended it.
 */
export async function enterVideoFull(root: HTMLElement, onExit: () => void): Promise<VideoFull> {
  const pic = pictureElement(root);
  if (!pic) throw new Error("no_picture");
  let video: FsVideo;
  let undo: () => void;
  if (pic instanceof HTMLVideoElement) {
    video = pic;
    undo = () => {};
  } else {
    const stream = (pic as HTMLCanvasElement & { captureStream?: () => MediaStream }).captureStream?.();
    if (!stream) throw new Error("no_capture");
    video = document.createElement("video");
    video.muted = video.autoplay = video.playsInline = true;
    video.dataset.testid = "video-full";
    // In the page (a browser may refuse one that isn't), over the picture, seen only full screen.
    video.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;opacity:0;pointer-events:none;background:#000";
    const show = document.createElement("style");
    show.textContent = '[data-testid="video-full"]:fullscreen{opacity:1!important}';
    video.srcObject = stream;
    root.append(show, video);
    void video.play()?.catch?.(() => {});
    undo = () => {
      for (const t of stream.getTracks()) t.stop();
      video.srcObject = null;
      video.remove();
      show.remove();
    };
  }
  // A live picture has no pause: the bar's button, or Space on the focused video, must not stop it.
  const keep = () => void video.play()?.catch?.(() => {});
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    document.removeEventListener("fullscreenchange", changed);
    video.removeEventListener("webkitendfullscreen", end);
    video.removeEventListener("pause", keep);
    undo();
    onExit();
  };
  const changed = () => {
    if (document.fullscreenElement !== video) end();
  };
  try {
    if (video.requestFullscreen) {
      await video.requestFullscreen({ navigationUI: "hide" });
      document.addEventListener("fullscreenchange", changed);
      // (Left again before this was listening.)
      if (document.fullscreenElement !== video) throw new Error("left");
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
      video.addEventListener("webkitendfullscreen", end);
    } else {
      throw new Error("no_api");
    }
  } catch (e) {
    over = true;
    undo();
    throw e;
  }
  video.addEventListener("pause", keep);
  return {
    exit: async () => {
      if (document.fullscreenElement === video) await document.exitFullscreen().catch(() => {});
      end();
    },
  };
}
