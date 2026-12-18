import { createContext, lazy, memo, Suspense, useContext, useEffect, useId, useMemo, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useT } from "@open-workspace/client-core/i18n";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Card } from "@open-workspace/client-core/ui/Card";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { Check, Copy } from "@open-workspace/client-core/ui/icons";
import { TextArea } from "@open-workspace/client-core/ui/TextArea";
import { answerBlock, answerText } from "@open-workspace/copilot-contracts";
import { fenceJson, indentJson, isJsonContainer } from "./answer-code";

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
const components: Components = {
  a: ({ href, children, title }) => {
    if (!href) return <>{children}</>;
    const file = href.startsWith("#/file/") || href.startsWith("/#/file/") || href.startsWith(window.location.origin + "/#/file/");
    return <a href={href} title={title} {...(file && { target: "_blank", rel: "noopener noreferrer" })}>{children}</a>;
  },
  // An untrusted answer cannot fetch a tracking pixel. Attachments have their own permission-checked viewer.
  img: ({ alt }) => <>{alt}</>,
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

/** Keep renderer identities stable across composer edits so local drafts and check marks survive. */
export const Answer = memo(function Answer({ text, scoped, complete }: { text: string; scoped: boolean; complete: boolean }) {
  const markdown = complete ? fenceJson(text) : text;
  const renderers = useMemo<Components>(() => ({
    ...components,
    ...(complete && !scoped && checklist),
    pre: ({ node, children }) => {
      const position = node?.position;
      const code = node?.children[0];
      const body = code?.type === "element" && code.children[0];
      const classes = code?.type === "element" && code.properties.className;
      const language = Array.isArray(classes) ? String(classes[0]).replace(/^language-/, "") : "";
      if (!body || body.type !== "text") return <pre>{children}</pre>;
      const source = body.value.replace(/\n$/, "");
      const data = complete && isJsonContainer(source);
      if (language.startsWith("workspace-")) {
        const block = complete && !scoped && position ? answerBlock(markdown.slice(position.start.offset, position.end.offset)) : undefined;
        if (block?.kind === "draft") return <EditableDraft initial={block.text}/>;
        if (block?.kind === "choices") return <ReplyChoices options={block.options}/>;
        if (!data) return <div className="cp-plain-block">{source}</div>;
      }
      const infer = !language || language === "text" || language === "plaintext" || language.startsWith("workspace-");
      return <CodeBlock language={data && infer ? "json" : language} source={source} complete={complete}/>;
    },
  }), [markdown, complete, scoped]);
  return <Markdown remarkPlugins={[remarkGfm]} components={renderers} disallowedElements={scoped ? ["a", "img"] : undefined} unwrapDisallowed>{markdown}</Markdown>;
});
