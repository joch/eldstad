import { Fragment, memo } from "react";
import { parseCodeBlocks, parseInlineCode } from "./message-code";

export const MessageText = memo(function MessageText({ body }: { body: string }) {
  return (
    <div className="message-text">
      {parseCodeBlocks(body).map(({ kind, value }, index) => kind === "code"
        ? <pre className="message-code-block" tabIndex={0} aria-label="Code block" key={index}><code>{value}</code></pre>
        : <div className="message-copy" key={index}>
          {parseInlineCode(value).map((part, offset) => part.kind === "code"
            ? <code key={offset}>{part.value}</code>
            : <Fragment key={offset}>{part.value}</Fragment>)}
        </div>)}
    </div>
  );
});
