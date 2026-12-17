import { useEffect, useRef } from "react";
import ReactMarkdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

type Element = NonNullable<ExtraProps["node"]>;

/** Locate the innermost rendered block by its source position, even if multiple paragraphs have identical text. */
function markPassage(children: Element["children"], offset: number): boolean {
  for (const child of children) {
    if (child.type !== "element" || !child.position) continue;
    const { start, end } = child.position;
    if (start.offset === undefined || end.offset === undefined || start.offset > offset || end.offset <= offset) continue;
    if (markPassage(child.children, offset)) return true;
    if (!/^(p|h[1-6]|li|tr|pre|blockquote|hr)$/.test(child.tagName)) continue;
    child.properties.dataPassage = "focused";
    return true;
  }
  return false;
}

/**
 * Renders Markdown with GitHub's extensions (tables, task lists, strikethrough), the same pair of packages
 * univer-workspace uses. react-markdown builds elements rather than HTML, so raw HTML in a file stays text.
 */
export default function Markdown({ source, offset }: { source: string; offset?: number }) {
  const article = useRef<HTMLElement>(null);
  useEffect(() => {
    article.current?.querySelector('[data-passage="focused"]')?.scrollIntoView({ block: "center" });
  }, [source, offset]);
  const focus = () => (tree: Pick<Element, "children">) => {
    if (offset !== undefined) markPassage(tree.children, offset);
  };
  return <article ref={article} className="dv-paper dv-prose">
    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[focus]} components={{
      // Links leave the workspace in a new tab.
      a: ({ node: _node, ...properties }) => <a {...properties} target="_blank" rel="noreferrer noopener"/>,
    }}>{source}</ReactMarkdown>
  </article>;
}
