import { Fragment } from "react";
import { channelTopicLinks } from "./channel-topic";
import { SafeLink } from "./safe-link";

export function ChannelTopicText({ text, className, context, preview = false }: {
  text: string; className?: string; context?: string; preview?: boolean;
}) {
  let end = 0;
  let title = "";
  const parts = channelTopicLinks(text).map(({ start, end: next, label, href }) => {
    const prefix = text.slice(end, start);
    end = next;
    title += prefix + label;
    return <Fragment key={start}>{prefix}<SafeLink href={href} text={label} className="channel-topic-link" /></Fragment>;
  });
  const remainder = text.slice(end);
  const suffix = context ? (text ? " · " : "") + context : "";
  return <p className={className} title={preview ? title + remainder + suffix : undefined}>{parts}{remainder}{suffix}</p>;
}
