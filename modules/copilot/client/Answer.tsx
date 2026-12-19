import { Children, createContext, lazy, memo, Suspense, useContext, useEffect, useId, useMemo, useState } from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkMath from "remark-math";
import remarkGfm from "remark-gfm";
import "./answer-visual.css";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { Check, Copy } from "@open-workspace/client-core/ui/icons";
import { TextArea } from "@open-workspace/client-core/ui/TextArea";
import { routes } from "@open-workspace/core/api";
import { documentRoute } from "@open-workspace/core/navigation";
import { isImageAttachment } from "./AttachmentCards";
import { answerBlock, answerBody, answerText, visualText, type RunAttachment, type Visual } from "@open-workspace/copilot-contracts";
import { answerMarkdown, illustrateSections, indentJson, isJsonContainer, recoverControl } from "./answer-code";

export const InsertReply = createContext<((reply: string) => void) | undefined>(undefined);

export function CopyText({ text, kind, onCopy }: { text: string; kind: "answer" | "code" | "draft"; onCopy?: () => void }) {
  const t = useT();
  const [state, setState] = useState<"copied" | "failed">();
  useEffect(() => {
    if (!state) return;
    const timer = window.setTimeout(() => setState(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(kind === "answer" ? answerText(text) : text);
      setState("copied");
      onCopy?.();
    } catch { setState("failed"); }
  }
  const label = t(kind === "answer" ? "copilot.answer.copy" : kind === "code" ? "copilot.answer.copyCode" : "copilot.answer.copyDraft");
  const hint = state === "failed" ? t("copilot.answer.copyFailed") : state ? t("copilot.answer.copied") : label;
  const Icon = state === "copied" ? Check : Copy;
  if (kind === "answer") return <>
    <button type="button" className="cp-icon cp-copy-answer" aria-label={label} title={hint} data-testid="copilot-copy-answer" onClick={() => void copy()}>
      <Icon size={18} aria-hidden/>
    </button>
    {state === "failed" && <span role="status">{hint}</span>}
  </>;
  return <Button size="sm" icon={Icon} disabled={!text.trim()} aria-live="polite" onClick={() => void copy()}>{hint}</Button>;
}

const CodeSyntax = lazy(() => import("./CodeSyntax").catch(() => ({ default: ({ text }: { text: string }) => text })));
const languageNames = new Map([
  ["ts", "TypeScript"], ["typescript", "TypeScript"], ["js", "JavaScript"], ["javascript", "JavaScript"],
  ["json", "JSON"], ["html", "HTML"], ["xml", "XML"], ["yaml", "YAML"], ["yml", "YAML"], ["css", "CSS"],
  ["tsx", "TSX"], ["jsx", "JSX"], ["sql", "SQL"], ["python", "Python"], ["py", "Python"], ["go", "Go"],
  ["java", "Java"], ["rust", "Rust"], ["cpp", "C++"], ["csharp", "C#"], ["bash", "Bash"], ["shell", "Shell"],
]);

export function CodeBlock({ language, source, complete }: { language: string; source: string; complete: boolean }) {
  const t = useT();
  const syntax = language.toLowerCase();
  const text = complete && syntax === "json" ? indentJson(source) : source;
  const label = languageNames.get(syntax) ?? (language || t("copilot.answer.code"));
  // Avoid tokenizing a partial stream or locking up the thread on a large generated file.
  const highlight = complete && syntax && text.length <= 32_000;
  return <div className="cp-code" dir="ltr">
    <div className="cp-code-bar"><span>{label}</span>{complete && <CopyText kind="code" text={source}/>}</div>
    <pre tabIndex={0}><code>{highlight
      ? <Suspense fallback={text}><CodeSyntax language={syntax} text={text}/></Suspense>
      : text}</code></pre>
  </div>;
}

function EditableDraft({ initial }: { initial: string }) {
  const t = useT();
  const [text, setText] = useState(initial);
  return <Card className="cp-answer-draft">
    <TextArea className="cp-draft-field" label={t("copilot.answer.draft")} rows={5} value={text} onChange={event => setText(event.target.value)}/>
    <CopyText kind="draft" text={text}/>
  </Card>;
}

function ReplyChoices({ options }: { options: string[] }) {
  const t = useT();
  const insert = useContext(InsertReply);
  return <div className="cp-choices">
    <span>{t("copilot.answer.choices")}</span>
    <div className="cp-card-actions">{options.map(option =>
      <Button key={option} variant="outlined" disabled={!insert} onClick={() => insert?.(option)}><bdi>{option}</bdi></Button>)}</div>
  </div>;
}

const TaskLabel = createContext("");
const Illustrations = createContext<RunAttachment[] | undefined>(undefined);
const Formula = lazy(() => import("./Formula").catch(() => ({ default: ({ expression }: { expression: string }) => <>{expression}</> })));
const Diagram = lazy(() => import("./Diagram").catch(() => ({ default: ({ fallback }: { fallback: React.ReactNode }) => <>{fallback}</> })));
const AnswerVisual = lazy(() => import("./AnswerVisual").catch(() => ({ default: ({ view }: { view: Visual }) => <div className="cp-plain-block">{visualText(view)}</div> })));
function ViewSource({ language, source, complete }: { language: string; source: string; complete: boolean }) {
  const t = useT();
  return <details className="cp-view-source">
    <summary>{complete ? t("copilot.visual.unavailable") : t("copilot.visual.source")}</summary>
    <CodeBlock language={language} source={source} complete={complete}/>
  </details>;
}

const PagePreview = lazy(() => import("./PagePreview").catch(() => ({ default: ({ html }: { html: string }) => <CodeBlock language="html" source={html} complete/> })));

export function AnswerImage({ src, alt, caption }: { src?: string; alt: string; caption?: boolean }) {
  const files = useContext(Illustrations);
  const [failed, fail] = useState(false);
  const index = /^#attachment-([1-9]\d?)$/.exec(src ?? "");
  const file = index ? files?.[Number(index[1]) - 1] : files?.find(f => src === "#" + documentRoute(f.id));
  if (failed || !file || (file.state && file.state !== "ok") || !isImageAttachment(file)) return <>{alt}</>;
  return <a className="cp-illustration" href={"#" + documentRoute(file.id)} target="_blank" rel="noopener noreferrer">
    <img src={routes.fileContent(file.id)} alt={alt || file.name} loading="lazy" onError={() => fail(true)}/>
    {caption && <span>{alt || file.name}</span>}
  </a>;
}

const components: Components = {
  a: ({ href, children, title }) => {
    if (!href) return <>{children}</>;
    const file = href.startsWith("#/file/") || href.startsWith("/#/file/") || href.startsWith(window.location.origin + "/#/file/");
    return <a href={href} title={title} {...(file && { target: "_blank", rel: "noopener noreferrer" })}>{children}</a>;
  },
  // An untrusted answer cannot fetch a tracking pixel. Attachments have their own permission-checked viewer.
  img: ({ src, alt }) => <AnswerImage src={typeof src === "string" ? src : undefined} alt={alt ?? ""} caption/>,
  table: ({ children }) => <div className="cp-answer-table" tabIndex={0}><table>{children}</table></div>,
};

const checklist: Components = {
  li: function ListItem({ className, children }) {
    const id = useId();
    if (className !== "task-list-item") return <li>{children}</li>;
    return <li id={id} className={className}><TaskLabel.Provider value={id}>{children}</TaskLabel.Provider></li>;
  },
  ul: function Items({ className, children }) {
    const t = useT();
    if (className !== "contains-task-list") return <ul>{children}</ul>;
    return <Card className="cp-checklist"><span>{t("copilot.answer.checklist")}</span><ul className={className}>{children}</ul></Card>;
  },
  input: function Task({ checked }) {
    const id = useContext(TaskLabel);
    return <Checkbox aria-labelledby={id} defaultChecked={checked}/>;
  },
};

function inlineMath(expression: string) {
  // Currency ranges like "$5 to $9" must keep both signs.
  if (!expression || /\s$/.test(expression)) return "$" + expression + "$";
  return <Suspense fallback={expression}><Formula expression={expression}/></Suspense>;
}

// A model may decorate a standalone file link with an icon or emphasis.
// Keep paragraphs that add an explanation or refer to a different file.
function isDeliveryLink(node: ExtraProps["node"], outputs: string[]): boolean {
  const content = node?.children.filter(child => child.type !== "text" || !/^[\s\p{Extended_Pictographic}\uFE0F\u200D]*$/u.test(child.value));
  const only = content?.length === 1 && content[0];
  if (!only || only.type !== "element") return false;
  if (only.tagName === "strong" || only.tagName === "em") return isDeliveryLink(only, outputs);
  return only.tagName === "a" && outputs.some(id => only.properties.href === "#" + documentRoute(id));
}

type AnswerProps = {
  text: string;
  prompt?: string;
  complete: boolean;
  scoped: boolean;
  attachments?: RunAttachment[];
  outputs?: string[];
  onCitation?(number: number): void;
};

/** Keep renderer identities stable across composer edits so local drafts and check marks survive. */
export const Answer = memo(function Answer({ text, prompt, scoped, complete, attachments, outputs, onCitation }: AnswerProps) {
  const images = complete && !scoped && attachments?.every(isImageAttachment) ? attachments.length : 0;
  const body = answerBody(text);
  const content = complete && !scoped && prompt ? recoverControl(body, prompt) : body;
  const markdown = complete ? illustrateSections(answerMarkdown(content, Boolean(onCitation)), images) : content;
  const renderers = useMemo<Components>(() => {
    const cited = (children: React.ReactNode) => Children.map(children, child => {
      if (!onCitation || typeof child !== "string") return child;
      return child.split(/(\[\d+\])/g).map((word, i) => {
        const match = /^\[(\d+)\]$/.exec(word);
        return match ? <button key={i} type="button" className="nb-cite-pill" onClick={() => onCitation(Number(match[1]))}>{word}</button> : word;
      });
    });
    return {
      ...components,
      ...(outputs?.length && {
        p: ({ node, children }) => isDeliveryLink(node, outputs) ? null : <p>{children}</p>,
      }),
      ...(onCitation && {
        p: ({ children }) => <p>{cited(children)}</p>,
        li: ({ children }) => <li>{cited(children)}</li>,
        strong: ({ children }) => <strong>{cited(children)}</strong>,
        em: ({ children }) => <em>{cited(children)}</em>,
        td: ({ children }) => <td>{cited(children)}</td>,
      }),
      ...(complete && !scoped && checklist),
      code: ({ children, className }) => complete && className?.includes("math-inline") && typeof children === "string"
        ? inlineMath(children) : <code>{children}</code>,
      pre: ({ node, children }) => {
        const position = node?.position;
        const code = node?.children[0];
        const body = code?.type === "element" && code.children[0];
        const classes = code?.type === "element" && code.properties.className;
        const language = Array.isArray(classes) ? String(classes[0]).replace(/^language-/, "") : "";
        if (!body || body.type !== "text") return <pre>{children}</pre>;
        const source = body.value.replace(/\n$/, "");
        const data = complete && isJsonContainer(source);
        const fenced = position && markdown.slice(position.start.offset, position.end.offset);
        const fallback = <CodeBlock language={language} source={source} complete={complete}/>;
        if (complete && language === "math" && Array.isArray(classes) && classes.includes("math-display")) {
          return <Suspense fallback={source}><Formula expression={source} display/></Suspense>;
        }
        if (complete && language === "mermaid" && fenced?.endsWith("\n```")) {
          return <Suspense fallback={fallback}><Diagram source={source} fallback={fallback}/></Suspense>;
        }
        if (language.startsWith("workspace-")) {
          const block = complete && fenced ? answerBlock(fenced) : undefined;
          if (block?.kind === "visual" && (!scoped || block.view.kind !== "form")) {
            return <Suspense fallback={block.view.title}><AnswerVisual view={block.view}/></Suspense>;
          }
          if (!scoped && language === "workspace-html") {
            const code = <ViewSource language="html" source={source} complete={complete}/>;
            return block?.kind === "page" ? <Suspense fallback={<LoadingBar/>}><PagePreview html={block.html}/></Suspense> : code;
          }
          if (!block && (language === "workspace-view" || language === "workspace-form")) {
            return <ViewSource language="json" source={source} complete={complete}/>;
          }
          if (!scoped && !data && block?.kind === "draft") return <EditableDraft initial={block.text}/>;
          if (!scoped && block?.kind === "choices") return <ReplyChoices options={block.options}/>;
          if (language === "workspace-html") return <CodeBlock language="html" source={source} complete={complete}/>;
          if (!data) return <div className="cp-plain-block">{source}</div>;
        }
        const infer = !language || language === "text" || language === "plaintext" || language.startsWith("workspace-");
        return data && infer ? <CodeBlock language="json" source={source} complete={complete}/> : fallback;
      },
    };
  }, [markdown, complete, scoped, onCitation, outputs]);
  return <Illustrations.Provider value={complete && !scoped ? attachments : undefined}>
    <Markdown remarkPlugins={[remarkGfm, remarkMath]} components={renderers}
      disallowedElements={scoped ? ["a", "img"] : undefined} unwrapDisallowed>{markdown}</Markdown>
  </Illustrations.Provider>;
});

export function ReadOnlyAnswer({ text, onCitation }: Pick<AnswerProps, "text" | "onCitation">) {
  return <div className="cp-answer"><div className="cp-text"><Answer text={text} onCitation={onCitation} complete scoped/></div></div>;
}
