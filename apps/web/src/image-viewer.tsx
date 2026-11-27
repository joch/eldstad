import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChatIcon } from "./chat-icons";
import "./image-viewer.css";

const zoomLevels = [1, 1.5, 2, 3];

export function ImageViewer({ name, src, downloadUrl, onClose }: {
  name: string;
  src: string;
  downloadUrl: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [zoom, setZoom] = useState(0);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>();
  const [imageSize, setImageSize] = useState<{ width: number; height: number }>();
  const [failed, setFailed] = useState(false);
  const scale = zoomLevels[zoom];
  const displayWidth = imageSize && stageSize && Math.floor(scale * Math.min(
    imageSize.width, stageSize.width, stageSize.height * imageSize.width / imageSize.height,
  ));

  useLayoutEffect(() => {
    const element = dialog.current;
    const viewport = stage.current;
    if (!element || !viewport) return;
    element.showModal();
    closeButton.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setStageSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      element.close();
    };
  }, []);

  function changeZoom(step: number) {
    if (!displayWidth) return;
    setZoom((current) => Math.max(0, Math.min(zoomLevels.length - 1, current + step)));
  }

  return createPortal(<dialog className="image-viewer" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="image-viewer-layout">
      <header className="image-viewer-header">
        <h2 id={titleId} title={name}>{name}</h2>
        <a className="image-viewer-action" href={downloadUrl} download={name} aria-label={`Download ${name}`} title="Download image">
          <ChatIcon name="download" />
        </a>
        <button type="button" className="image-viewer-action" ref={closeButton} onClick={onClose} aria-label="Close image" title="Close image">
          <ChatIcon name="close" />
        </button>
      </header>
      <div className="image-viewer-stage" ref={stage} tabIndex={zoom ? 0 : undefined} aria-label={zoom ? "Zoomed image" : undefined}>
        {failed ? <p role="alert">Couldn’t load this image.</p> : <img src={src} alt={name} draggable={false}
          style={{ width: displayWidth || undefined }} onError={() => setFailed(true)}
          onLoad={({ currentTarget }) => setImageSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })} />}
      </div>
      <footer className="image-viewer-zoom" aria-label="Image zoom" hidden={failed}>
        <button type="button" className="image-viewer-action" onClick={() => changeZoom(-1)}
          aria-label="Zoom out" aria-disabled={!displayWidth || zoom === 0}><ChatIcon name="minus" /></button>
        <output aria-live="polite">{zoom === 0 ? "Fit" : `${scale * 100}%`}</output>
        <button type="button" className="image-viewer-action" onClick={() => changeZoom(1)}
          aria-label="Zoom in" aria-disabled={!displayWidth || zoom === zoomLevels.length - 1}><ChatIcon name="plus" /></button>
      </footer>
    </div>
  </dialog>, document.body);
}
