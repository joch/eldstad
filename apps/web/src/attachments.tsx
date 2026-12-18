import type { ChatAttachment } from "@eldstad/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { ChatIcon } from "./chat-icons";
import type { DraftAttachment } from "./composer-attachments";
import { ImageViewer } from "./image-viewer";

function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return Math.round(bytes / 1024) + " KB";
  return Math.round(bytes / 1024 ** 2 * 10) / 10 + " MB";
}

export function AttachmentPicker({ disabled, onSelect }: { disabled: boolean; onSelect: (files: File[]) => void }) {
  const details = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);
  const mediaPicker = useRef<HTMLInputElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (disabled && details.current) {
      details.current.open = false;
      return;
    }
    function closeOutside(event: PointerEvent) {
      const picker = details.current;
      if (picker && event.target instanceof Node && !picker.contains(event.target)) picker.open = false;
    }
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [disabled, open]);

  function pick(input: HTMLInputElement | null) {
    if (disabled || !input) return;
    if (details.current) details.current.open = false;
    summary.current?.focus({ preventScroll: true });
    input.click();
  }

  function select(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (files.length && !disabled) onSelect(files);
  }

  return (
    <details className="attachment-picker" ref={details} onToggle={({ currentTarget }) => setOpen(currentTarget.open)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !details.current?.open) return;
        event.stopPropagation();
        details.current.open = false;
        summary.current?.focus({ preventScroll: true });
      }}>
      <summary className="attachment-toggle" ref={summary} aria-label="Add attachment" aria-disabled={disabled || undefined}
        title="Add attachment" onClick={(event) => { if (disabled) event.preventDefault(); }}><ChatIcon name="plus" /></summary>
      <div className="attachment-menu" role="group" aria-label="Add an attachment">
        <button type="button" onClick={() => pick(mediaPicker.current)}><ChatIcon name="photo" /> Add photo or video</button>
        <button type="button" onClick={() => pick(filePicker.current)}><ChatIcon name="file" /> Add file</button>
      </div>
      <input ref={mediaPicker} type="file" aria-label="Select photos and videos" accept="image/*,video/*" multiple hidden onChange={select} />
      <input ref={filePicker} type="file" aria-label="Select files" multiple hidden onChange={select} />
    </details>
  );
}

export function DraftAttachments({ attachments, disabled, allowRetry, onRetry, onRemove }: {
  attachments: DraftAttachment[];
  disabled: boolean;
  allowRetry: boolean;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const previousCount = useRef(attachments.length);
  useLayoutEffect(() => {
    if (list.current && attachments.length > previousCount.current) {
      list.current.scrollLeft = list.current.scrollWidth;
    }
    previousCount.current = attachments.length;
  }, [attachments.length]);
  if (!attachments.length) return null;

  return <ul className="composer-attachments" role="list" aria-label="Draft attachments" ref={list}>
    {attachments.map((entry) => {
      const name = entry.state === "ready" ? entry.attachment.name : entry.file.name;
      const size = entry.state === "ready" ? entry.attachment.size : entry.file.size;
      const preview = entry.state !== "ready" || entry.attachment.preview ? entry.previewUrl : undefined;
      const video = (entry.state === "ready" ? entry.attachment.contentType : entry.file.type).startsWith("video/");
      const compactPhoto = entry.state === "ready" && Boolean(preview) && !video;
      return (
        <li className="draft-attachment" data-compact-photo={compactPhoto || undefined} key={entry.id}>
          <span className="draft-attachment-icon" aria-hidden="true">
            {!preview ? <ChatIcon name="file" /> : video
              ? <video src={preview} muted playsInline preload="metadata" />
              : <img src={preview} alt="" />}
          </span>
          <div className={compactPhoto ? "sr-only" : "draft-attachment-details"}>
            <strong title={name}>{name}</strong>
            {entry.state === "ready" && <span className="attachment-size">{fileSize(size)}</span>}
            {entry.state === "uploading" && <>
              <span className="attachment-size">Uploading…</span>
              <progress aria-label={`Uploading ${name}`} max={100} value={entry.progress} />
            </>}
            {entry.state === "failed" && <>
              <span className="attachment-error" role="alert">{entry.error}</span>
              {allowRetry && <button type="button" className="text-button attachment-retry" disabled={disabled}
                aria-label={`Retry ${name}`} onClick={() => onRetry(entry.id)}>Retry</button>}
            </>}
          </div>
          <button type="button" className="attachment-remove" disabled={disabled}
            aria-label={`Remove ${name}`} title={`Remove ${name}`} onClick={(event) => {
              const button = event.currentTarget;
              const composer = button.closest(".composer");
              const restoreFocus = document.activeElement === button;
              onRemove(entry.id);
              if (restoreFocus) requestAnimationFrame(() => {
                const target = composer?.querySelector<HTMLElement>(".attachment-toggle") ?? composer?.querySelector("textarea");
                target?.focus({ preventScroll: true });
              });
            }}><ChatIcon name="close" /></button>
        </li>
      );
    })}
  </ul>;
}

export function MessageAttachments({ attachments, getUrl }: {
  attachments: ChatAttachment[];
  getUrl: (id: string, preview?: boolean) => string;
}) {
  const [openId, setOpenId] = useState<string>();
  const openImage = attachments.find(({ id, preview }) => id === openId && preview);
  if (!attachments.length) return null;

  return <>
    <ul className="message-attachments" role="list" aria-label="Attachments">
      {attachments.map(({ id, name, size, preview, contentType }) => {
        const video = contentType.startsWith("video/");
        const details = <span className="attachment-download-details">
          <strong title={name}>{name}</strong><span className="attachment-size">{fileSize(size)}</span>
        </span>;
        return preview ? <li className="message-attachment-image" key={id}>
          {video ? <video className="message-attachment-preview" src={getUrl(id, true)} controls playsInline
            preload="metadata" aria-label={name} /> :
          <button type="button" className="message-attachment-preview" aria-label={`Open ${name}`} aria-haspopup="dialog"
            onClick={({ currentTarget }) => {
              currentTarget.focus({ preventScroll: true });
              setOpenId(id);
            }}>
            <img src={getUrl(id, true)} alt="" loading="lazy" decoding="async" />
          </button>}
          <div className="attachment-image-details">
            {details}
            <a className="attachment-image-download" href={getUrl(id)} download={name}
              aria-label={`Download ${name}`} title={video ? "Download video" : "Download image"}>
              <ChatIcon name="download" />
            </a>
          </div>
        </li> : <li className="message-attachment-file" key={id}>
          <a className="attachment-download" href={getUrl(id)} download={name} aria-label={`Download ${name}`}>
            <ChatIcon name="file" />{details}<ChatIcon name="download" />
          </a>
        </li>;
      })}
    </ul>
    {openImage && <ImageViewer key={openImage.id} name={openImage.name} src={getUrl(openImage.id, true)}
      downloadUrl={getUrl(openImage.id)} onClose={() => setOpenId(undefined)} />}
  </>;
}
