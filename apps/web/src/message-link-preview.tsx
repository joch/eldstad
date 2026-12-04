import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { firstPreviewLink, type MessageLinkPreviewData } from "@eldstad/protocol";
import { ApiError, api, messageLinkPreviewImageUrl } from "./api";
import type { ConversationCache } from "./conversation-cache";
import { webUrl } from "./message-format";
import { SafeLink } from "./safe-link";
import "./message-link-preview.css";

type PreviewTarget = { channelId: string; messageId: string; editVersion: number; onSessionExpired: () => void };

export const MessagePreviewCacheContext = createContext<ConversationCache | undefined>(undefined);

export function MessageLinkPreview({ body, ...target }: PreviewTarget & { body: string }) {
  const url = useMemo(() => firstPreviewLink(body), [body]);
  return url
    ? <VisibleMessageLinkPreview key={JSON.stringify([target.channelId, target.messageId, target.editVersion, body])} {...target} />
    : null;
}

function VisibleMessageLinkPreview({ channelId, messageId, editVersion, onSessionExpired }: PreviewTarget) {
  const anchor = useRef<HTMLSpanElement>(null);
  const cache = useContext(MessagePreviewCacheContext);
  const [preview, setPreview] = useState<MessageLinkPreviewData | null>();
  const [imageFailed, setImageFailed] = useState(false);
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

  return <SafeLink href={url}
    className={showVideoThumbnail ? "message-link-preview message-link-preview-video" : "message-link-preview"} text={<>
    {showVideoThumbnail && <span className="message-link-preview-video-image" aria-hidden="true">{thumbnail}</span>}
    <span className="message-link-preview-copy">
      <span className="message-link-preview-site"><bdi>{host}</bdi>{site && <> · <bdi>{site}</bdi></>}</span>
      <span className="message-link-preview-title">{preview.title}</span>
      {preview.description && <span className="message-link-preview-description">{preview.description}</span>}
    </span>
    {!showVideoThumbnail && thumbnail}
  </>} />;
}
