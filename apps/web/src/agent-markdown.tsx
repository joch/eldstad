import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { SafeLink } from "./safe-link";

const plugins = [remarkGfm];
const components: Components = {
  a: ({ href, children }) => <SafeLink href={href ?? ""} text={children} className="agent-source-link" />,
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
  pre: ({ children }) => <pre className="message-code-block" tabIndex={0} aria-label="Code block">{children}</pre>,
  table: ({ children }) => <div className="agent-markdown-table" role="region" aria-label="Table" tabIndex={0}>
    <table>{children}</table>
  </div>,
};

export default function AgentMarkdown({ body }: { body: string }) {
  return <div className="agent-markdown">
    <Markdown skipHtml remarkPlugins={plugins} components={components}>{body}</Markdown>
  </div>;
}
