import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders Markdown with GitHub's extensions (tables, task lists, strikethrough), the same pair of packages
 * univer-workspace uses. react-markdown builds elements rather than HTML, so raw HTML in a file stays text.
 */
export default function Markdown({ source }: { source: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    // Links leave the workspace in a new tab.
    a: ({ node: _node, ...properties }) => <a {...properties} target="_blank" rel="noreferrer noopener"/>,
  }}>{source}</ReactMarkdown>;
}
