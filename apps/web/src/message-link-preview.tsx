import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { firstPreviewLink, type MessageLinkPreviewData } from "@eldstad/protocol";
import { ApiError, api, messageLinkPreviewImageUrl } from "./api";
import { ChatIcon } from "./chat-icons";
import type { ConversationCache } from "./conversation-cache";
import { webUrl } from "./message-format";
import { SafeLink } from "./safe-link";
import "./message-link-preview.css";

type PreviewTarget = {
  channelId: string;
  messageId: string;
  editVersion: number;
  onSessionExpired: () => void;
  onRemove?: () => Promise<void>;
};

export const MessagePreviewCacheContext = createContext<ConversationCache | undefined>(undefined);

export function MessageLinkPreview({ body, ...target }: PreviewTarget & { body: string }) {
  const url = useMemo(() => firstPreviewLink(body), [body]);
  return url
    ? <VisibleMessageLinkPreview key={JSON.stringify([target.channelId, target.messageId, target.editVersion, body])} {...target} />
    : null;
}

function preserveMessageFocus(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (document.activeElement === button) button.closest("article")?.focus({ preventScroll: true });
  };
}

function VisibleMessageLinkPreview({ channelId, messageId, editVersion, onSessionExpired, onRemove }: PreviewTarget) {
  const anchor = useRef<HTMLSpanElement>(null);
  const cache = useContext(MessagePreviewCacheContext);
  const [preview, setPreview] = useState<MessageLinkPreviewData | null>();
  const [imageFailed, setImageFailed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const expireSession = useEffectEvent(() => onSessionExpired());

  useEffect(() => {
    const marker = anchor.current;
    if (!marker) return;

    const controller = new AbortController();
    const { signal } = controller;
    async function loadPreview() {
      const cached = await cache?.getPreview(channelId, messageId, editVersion).catch(() => undefined);
      if (signal.aborted) return;
      if (cached !== undefined) {
        setPreview(cached);
        return;
      }

      try {
        const { preview } = await api.messageLinkPreview(channelId, messageId, editVersion, signal);
        if (signal.aborted) return;
        cache?.savePreview(channelId, messageId, editVersion, preview);
        setPreview(preview);
      } catch (error: unknown) {
        if (signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) expireSession();
        setPreview(null);
      }
    }

    const observer = new IntersectionObserver((entries) => {
      if (signal.aborted || !entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void loadPreview();
    });
    observer.observe(marker);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [cache, channelId, messageId, editVersion]);

  async function remove() {
    if (!onRemove || removing) return;
    setRemoving(true);
    setRemoveFailed(false);
    try {
      await onRemove();
      setPreview(null);
    } catch {
      setRemoveFailed(true);
    } finally {
      setRemoving(false);
    }
  }

  if (preview === undefined) return <span ref={anchor} className="message-link-preview-anchor" aria-hidden="true" />;
  if (!preview) return null;

  const url = webUrl(preview.url);
  if (!url) return null;
  const host = new URL(url).hostname;
  const site = preview.siteName?.toLowerCase() === host ? undefined : preview.siteName;
  const showImage = preview.hasImage && !imageFailed;
  const showVideoThumbnail = showImage && preview.kind === "video";
  const thumbnail = showImage && <img
    src={messageLinkPreviewImageUrl(channelId, messageId, editVersion)} alt="" decoding="async" loading="lazy"
    className="message-link-preview-thumbnail" onError={() => setImageFailed(true)} />;

  return <>
    <div className="message-link-preview-row">
      <SafeLink href={url}
        className={showVideoThumbnail ? "message-link-preview message-link-preview-video" : "message-link-preview"} text={<>
        {showVideoThumbnail && <span className="message-link-preview-video-image" aria-hidden="true">{thumbnail}</span>}
        <span className="message-link-preview-copy">
          <span className="message-link-preview-site"><bdi>{host}</bdi>{site && <> · <bdi>{site}</bdi></>}</span>
          <span className="message-link-preview-title">{preview.title}</span>
          {preview.description && <span className="message-link-preview-description">{preview.description}</span>}
        </span>
        {!showVideoThumbnail && thumbnail}
      </>} />
      {onRemove && <button type="button" className="icon-button message-link-preview-remove" ref={preserveMessageFocus}
        aria-label="Remove link preview" title="Remove link preview" aria-disabled={removing || undefined} onClick={() => void remove()}>
        <ChatIcon name="close" />
      </button>}
    </div>
    {removeFailed && <p className="form-error" role="alert">Could not remove the link preview. Try again.</p>}
  </>;
}
