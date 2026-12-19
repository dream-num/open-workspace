import type { FileCard } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { formatBytes } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Crop, Download, ExternalLink, Fit, Play, X, ZoomIn, ZoomOut } from "@open-workspace/client-core/ui/icons";
import { routes } from "@open-workspace/core/api";
import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";

/*
 * In-chat media presentation (CHAT-043, CHAT-152):
 *   - ImageLightbox opens uploaded images directly inside Chat with zoom, pan, reset, keyboard and touch gestures
 *     without changing location.hash, preserving timeline scroll and restoring focus to its trigger on close.
 *   - InlineVideoCard renders a lazy thumbnail/poster with zero requests to the original video bytes until Play,
 *     then streams and seeks inline via Drive's authorized byte-range content route (206 Partial Content), releasing
 *     decoders on collapse/unmount and degrading cleanly on codec or non-range failures.
 */

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 5;
export const ZOOM_STEP = 0.5;

export function clampZoom(value: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value * 100) / 100));
}

export function releaseMediaElement(media: HTMLMediaElement | null) {
  if (!media) return;
  try {
    media.pause();
    media.removeAttribute("src");
    media.load();
  } catch {
    // Ignore teardown errors when the element is already detached.
  }
}

export function ImageLightbox({ name, src, driveHref, triggerRef, onClose, onEdit }: {
  name: string;
  src: string;
  driveHref?: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  onEdit?(image: HTMLImageElement): void;
}) {
  const t = useT();
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState<HTMLImageElement>();

  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const offsetRef = useRef(offset);
  offsetRef.current = offset;

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragState = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
    onBackdrop: boolean;
  } | null>(null);
  const pinchState = useRef<{ startDistance: number; startScale: number } | null>(null);

  const zoomIn = useCallback((step = ZOOM_STEP) => {
    setScale((current) => clampZoom(current + step));
  }, []);

  const zoomOut = useCallback((step = ZOOM_STEP) => {
    setScale((current) => {
      const next = clampZoom(current - step);
      if (next <= 1) setOffset({ x: 0, y: 0 });
      return next;
    });
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  // Capture focus on open without scrolling the underlying timeline, and restore focus to the trigger on close.
  useEffect(() => {
    const opener = triggerRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      opener?.focus({ preventScroll: true });
    };
  }, [triggerRef]);

  // Keyboard shortcuts and Tab focus trapping inside the modal dialog.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomIn();
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomOut();
        return;
      }
      if (event.key === "0") {
        event.preventDefault();
        resetView();
        return;
      }
      if (scaleRef.current > 1 && (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        const delta = 40;
        setOffset((current) => ({
          x: current.x + (event.key === "ArrowLeft" ? delta : event.key === "ArrowRight" ? -delta : 0),
          y: current.y + (event.key === "ArrowUp" ? delta : event.key === "ArrowDown" ? -delta : 0),
        }));
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusables = [...dialogRef.current.querySelectorAll<HTMLElement>(
          "button:not(:disabled), a[href], [tabindex]:not([tabindex=\"-1\"])",
        )];
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, zoomIn, zoomOut, resetView]);

  // Non-passive wheel zoom so page/timeline scrolling behind the dialog never moves.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    function onWheel(event: WheelEvent) {
      event.preventDefault();
      if (event.deltaY < 0) zoomIn(0.25);
      else if (event.deltaY > 0) zoomOut(0.25);
    }
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomIn, zoomOut]);

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic events may not support capture */ }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 2) {
      const [first, second] = [...pointers.current.values()];
      const distance = Math.hypot(first.x - second.x, first.y - second.y);
      pinchState.current = { startDistance: Math.max(1, distance), startScale: scaleRef.current };
      dragState.current = null;
      setDragging(false);
      return;
    }
    if (pointers.current.size === 1) {
      dragState.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: offsetRef.current.x,
        originY: offsetRef.current.y,
        moved: false,
        onBackdrop: event.target === event.currentTarget,
      };
      if (scaleRef.current > 1 && event.target !== event.currentTarget) setDragging(true);
    }
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 2 && pinchState.current) {
      const [first, second] = [...pointers.current.values()];
      const distance = Math.hypot(first.x - second.x, first.y - second.y);
      const next = clampZoom(pinchState.current.startScale * (distance / pinchState.current.startDistance));
      setScale(next);
      if (next <= 1) setOffset({ x: 0, y: 0 });
      return;
    }
    const active = dragState.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    if (Math.hypot(dx, dy) > 4) active.moved = true;
    if (scaleRef.current > 1) {
      setDragging(true);
      setOffset({ x: active.originX + dx, y: active.originY + dy });
    }
  }

  function endPointer(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    pointers.current.delete(event.pointerId);
    const active = dragState.current;
    if (active && active.pointerId === event.pointerId) {
      dragState.current = null;
      setDragging(false);
      if (!cancelled && active.onBackdrop && !active.moved) onClose();
    }
    if (pointers.current.size < 2) pinchState.current = null;
  }

  const percent = Math.round(scale * 100);

  return createPortal(
    <div
      ref={dialogRef}
      className="ch-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.media.imageViewer", { name })}
      data-zoom={percent}
    >
      <header className="ch-lightbox-bar">
        <span className="ch-lightbox-title" title={name}>{name}</span>
        <div className="ch-lightbox-controls">
          <button type="button" className="ch-lightbox-btn" aria-label={t("chat.media.zoomOut")} title={t("chat.media.zoomOut")} disabled={scale <= ZOOM_MIN} onClick={() => zoomOut()}>
            <ZoomOut size={20} aria-hidden="true"/>
          </button>
          <span className="ch-lightbox-zoom" aria-live="polite" data-testid="lightbox-zoom-level">{percent}%</span>
          <button type="button" className="ch-lightbox-btn" aria-label={t("chat.media.zoomIn")} title={t("chat.media.zoomIn")} disabled={scale >= ZOOM_MAX} onClick={() => zoomIn()}>
            <ZoomIn size={20} aria-hidden="true"/>
          </button>
          <button type="button" className="ch-lightbox-btn ch-lightbox-reset" aria-label={t("chat.media.reset")} title={t("chat.media.reset")} onClick={resetView}>
            <Fit size={18} aria-hidden="true"/><span>{t("chat.media.reset")}</span>
          </button>
          {onEdit && <button type="button" className="ch-lightbox-btn" title={t("chat.capture.editPicture", { name })} disabled={!loaded || failed} onClick={() => loaded && onEdit(loaded)}>
            <Crop size={18} aria-hidden="true"/><span>{t("chat.media.edit")}</span>
          </button>}
          {driveHref && <a className="ch-lightbox-btn ch-lightbox-drive" href={driveHref} target="_blank" rel="noopener noreferrer" title={t("chat.media.openInDrive")} onClick={onClose}>
            <ExternalLink size={18} aria-hidden="true"/><span>{t("chat.media.openInDrive")}</span>
          </a>}
          <button ref={closeRef} type="button" className="ch-lightbox-btn ch-lightbox-close" aria-label={t("chat.media.closeViewer")} title={t("chat.media.closeViewer")} onClick={onClose}>
            <X size={20} aria-hidden="true"/>
          </button>
        </div>
      </header>
      <div
        ref={stageRef}
        className={`ch-lightbox-stage ${scale > 1 ? "zoomed" : ""} ${dragging ? "dragging" : ""}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => endPointer(event, false)}
        onPointerCancel={(event) => endPointer(event, true)}
      >
        {!loaded && !failed && <LoadingBar placement="overlay" label={t("chat.loading")}/>}
        {failed ? (
          <div className="ch-lightbox-error" role="alert">
            <p>{t("chat.media.imageError")}</p>
            {driveHref && <a className="ch-lightbox-btn ch-lightbox-drive" href={driveHref} target="_blank" rel="noopener noreferrer" onClick={onClose}>
              <ExternalLink size={18} aria-hidden="true"/><span>{t("chat.media.openInDrive")}</span>
            </a>}
          </div>
        ) : (
          <img
            className="ch-lightbox-image"
            src={src}
            onLoad={event => setLoaded(event.currentTarget)}
            alt={name}
            draggable={false}
            data-scale={scale}
            data-pan-x={Math.round(offset.x)}
            data-pan-y={Math.round(offset.y)}
            style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})` }}
            onDoubleClick={() => {
              if (scale !== 1 || offset.x !== 0 || offset.y !== 0) resetView();
              else setScale(2);
            }}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>,
    document.body,
  );
}

export function InlineVideoCard({ card, driveHref }: {
  card: Pick<FileCard, "id" | "name" | "preview" | "size">;
  driveHref: string;
}) {
  const t = useT();
  const [playing, setPlaying] = useState(false);
  const [metadataReady, setMetadataReady] = useState(false);
  // Whether the file could not be played; the text is chosen when it is drawn, so that nothing here depends on `t`.
  const [playbackError, setPlaybackError] = useState(false);
  const [rangeUnsupported, setRangeUnsupported] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const contentUrl = routes.fileContent(card.id);
  const name = card.name ?? "";

  useEffect(() => {
    if (!playing) return;
    let live = true;
    const controller = new AbortController();
    // Probe whether the video source supports HTTP byte ranges only after the user clicks Play.
    void fetch(contentUrl, { headers: { Range: "bytes=0-0" }, signal: controller.signal })
      .then((response) => {
        const acceptRanges = (response.headers.get("accept-ranges") ?? "").toLowerCase();
        const supportsRange = response.status === 206 || acceptRanges.includes("bytes");
        controller.abort();
        if (!live) return;
        if (!response.ok && response.status !== 206) {
          setPlaybackError(true);
        } else if (!supportsRange) {
          setRangeUnsupported(true);
        }
      })
      .catch(() => {
        // Aborted after headers or network error; media errors are handled by <video onError>.
      });
    const element = videoRef.current;
    return () => {
      live = false;
      controller.abort();
      releaseMediaElement(element ?? videoRef.current);
    };
    // Only what the player plays is named here. `useT` answers a new function each time the bubble is drawn, and with it
    // among these every new drawing, a message arriving is enough, ended the effect and emptied the player mid-play.
  }, [playing, contentUrl]);

  function startPlayback() {
    setMetadataReady(false);
    setPlaybackError(false);
    setRangeUnsupported(false);
    setPlaying(true);
  }

  function closePlayback() {
    releaseMediaElement(videoRef.current);
    setPlaying(false);
    setPlaybackError(false);
    setRangeUnsupported(false);
  }

  return (
    <div
      className="ch-video-card"
      data-video-state={playing ? (playbackError ? "error" : "playing") : "poster"}
      data-range-supported={rangeUnsupported ? "false" : "true"}
    >
      {!playing ? (
        <button type="button" className="ch-video-poster" aria-label={t("chat.media.playVideo", { name })} onClick={startPlayback}>
          {card.preview && <img className="ch-video-thumb" src={card.preview} alt="" loading="lazy" draggable={false}/>}
          <span className="ch-video-play"><Play size={24} filled aria-hidden="true"/></span>
          {card.size !== undefined && <span className="ch-video-size">{formatBytes(card.size)}</span>}
        </button>
      ) : (
        <div className="ch-video-stage">
          <button type="button" className="ch-video-close" aria-label={t("chat.media.closeVideo")}
            title={t("chat.media.closeVideo")} onClick={closePlayback}>
            <X size={18} aria-hidden="true"/>
          </button>
          {playbackError ? (
            <div className="ch-video-error" role="alert">
              <p>{t("chat.media.videoError")}</p>
              <div className="ch-video-error-actions">
                <a className="text-button" href={driveHref} target="_blank" rel="noopener noreferrer">{t("chat.media.openInDrive")}</a>
                <a className="text-button" href={contentUrl} download={name}>{t("chat.media.download")}</a>
              </div>
            </div>
          ) : (
            <>
              {!metadataReady && <LoadingBar placement="overlay" label={t("chat.loading")}/>}
              <video
                ref={videoRef}
                className="ch-video-player"
                src={contentUrl}
                poster={card.preview}
                controls
                preload="metadata"
                playsInline
                autoPlay
                onLoadedMetadata={(event) => {
                  setMetadataReady(true);
                  const element = event.currentTarget;
                  if (element.seekable.length === 0 || (Number.isFinite(element.duration) && element.duration > 0 && element.seekable.end(element.seekable.length - 1) <= 0)) {
                    setRangeUnsupported(true);
                  }
                }}
                onError={() => {
                  releaseMediaElement(videoRef.current);
                  setPlaybackError(true);
                }}
              />
              {rangeUnsupported && (
                <p className="ch-video-notice" role="status">
                  {t("chat.media.videoNoRange")}{" "}
                  <a href={driveHref} target="_blank" rel="noopener noreferrer">{t("chat.media.openInDrive")}</a>
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
