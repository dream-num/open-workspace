import type { ReactNode } from "react";
import { refractor } from "refractor/core";
import bash from "refractor/bash";
import cpp from "refractor/cpp";
import csharp from "refractor/csharp";
import css from "refractor/css";
import diff from "refractor/diff";
import go from "refractor/go";
import java from "refractor/java";
import json from "refractor/json";
import python from "refractor/python";
import rust from "refractor/rust";
import sql from "refractor/sql";
import tsx from "refractor/tsx";
import yaml from "refractor/yaml";

// TSX registers TypeScript, JavaScript, JSX and markup along with its own grammar.
for (const syntax of [tsx, bash, cpp, csharp, css, diff, go, java, json, python, rust, sql, yaml]) refractor.register(syntax);

type Tokens = ReturnType<typeof refractor.highlight>["children"];

/** Only emit text and spans. Model text and highlighter attributes never become HTML. */
function render(tokens: Tokens): ReactNode {
  return tokens.map((token, index) => {
    if (token.type === "text") return token.value;
    if (token.type !== "element") return null;
    const names = token.properties.className;
    return <span key={index} data-token={Array.isArray(names) ? names.join(" ") : undefined}>{render(token.children)}</span>;
  });
}

export default function CodeSyntax({ language, text }: { language: string; text: string }) {
  if (!refractor.registered(language)) return text;
  try { return render(refractor.highlight(text, language).children); }
  catch { return text; }
}
