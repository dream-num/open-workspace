/*
 * The runtime expressions of a flow (decision 0036, item 5): the Open Workflow DSL's default language, jq, in the
 * subset a flow needs to read earlier steps' outputs, compare, compute and build values. It is the module's own
 * interpreter, pure and small, shared by the page (which reads expressions to draw variables as chips) and the server
 * (which evaluates them); it never hands anything to `eval` (decision 0002, and decision 0050 for the choice).
 *
 *   paths       .  .a  .a.b  .["a b"]  .[0]  .[-1]  .a?  $context.extract.amount  $workflow.input[0].data.name
 *   literals    1  1.5  "text \(.a)"  true  false  null  [1, .a]  {name: .a, "b": 2, $item, (.k): 1, c}
 *   operators   |  //  or  and  == != < <= > >=  + - * / %  unary -
 *   control     if A then B elif C then D else E end
 *   functions   not length keys values type tostring tonumber ascii_downcase ascii_upcase floor ceil round abs fromdateiso8601
 *               first last reverse sort unique add min max empty  map(f) select(f) has(k) contains(x) startswith(s)
 *               endswith(s) test(re) split(s) join(s) ltrimstr(s) rtrimstr(s)
 *
 * jq's streams are reduced to one value per expression; `empty` and a `select` that fails produce nothing, which an
 * array construction or `map` leaves out and anywhere else reads as null.
 */

export type Node =
  | { type: "identity" }
  | { type: "variable"; name: string }
  | { type: "literal"; value: unknown }
  | { type: "string"; parts: (string | Node)[] }
  | { type: "field"; of: Node; name: string; optional?: boolean }
  | { type: "index"; of: Node; index: Node; optional?: boolean }
  | { type: "iterate"; of: Node }
  | { type: "array"; items: Node[] }
  | { type: "object"; entries: { key: Node; value: Node }[] }
  | { type: "pipe"; left: Node; right: Node }
  | { type: "binary"; operator: string; left: Node; right: Node }
  | { type: "negate"; of: Node }
  | { type: "if"; branches: { when: Node; then: Node }[]; otherwise?: Node }
  | { type: "call"; name: string; args: Node[] };

export class ExpressionError extends Error {}

const EMPTY = Symbol("empty");
/** The values `.[]` goes through: what follows it in a pipe is done to each, and a list built around it holds them all. */
class Stream {
  readonly values: unknown[];
  constructor(values: unknown[]) { this.values = values; }
}
const spread = (values: unknown[]) => values.flatMap((value) => value instanceof Stream ? value.values : [value]).filter((value) => value !== EMPTY);
/** A stream where one value is needed reads as the list of its values. */
const one = (value: unknown) => value instanceof Stream ? value.values : value;

/** Whether a value of a flow's definition is a runtime expression, `${ … }`. */
export const isExpression = (value: unknown): value is string => typeof value === "string" && /^\s*\$\{[\s\S]*\}\s*$/.test(value);
/** The jq inside `${ … }`. */
export const expressionBody = (value: string) => value.trim().slice(2, -1).trim();

type Token = { kind: "number" | "string" | "ident" | "variable" | "punct" | "end"; value: string; parts?: (string | Token[])[]; at: number };

const PUNCT = ["//", "==", "!=", "<=", ">=", "|", "<", ">", "+", "-", "*", "/", "%", ".", "[", "]", "(", ")", "{", "}", ",", ":", ";", "?"];

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < source.length) {
    const char = source[at];
    if (/\s/.test(char)) { at += 1; continue; }
    if (char === "#") { while (at < source.length && source[at] !== "\n") at += 1; continue; }
    const start = at;
    if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(source[at + 1] ?? "") && !/[A-Za-z0-9_\])}"]/.test(source[at - 1] ?? ""))) {
      const match = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(source.slice(at))!;
      tokens.push({ kind: "number", value: match[0], at: start });
      at += match[0].length;
      continue;
    }
    if (char === '"') {
      const parts: (string | Token[])[] = [];
      let text = "";
      at += 1;
      for (;;) {
        if (at >= source.length) throw new ExpressionError("A text is not closed: it needs a \" at its end.");
        const next = source[at];
        if (next === '"') { at += 1; break; }
        if (next === "\\") {
          const escaped = source[at + 1];
          if (escaped === "(") {
            // An interpolation: the expression up to the parenthesis that closes it.
            let depth = 1;
            let end = at + 2;
            let inText = false;
            while (end < source.length && depth > 0) {
              const c = source[end];
              if (inText) { if (c === "\\") end += 1; else if (c === '"') inText = false; } else if (c === '"') inText = true;
              else if (c === "(") depth += 1;
              else if (c === ")") depth -= 1;
              end += 1;
            }
            if (depth) throw new ExpressionError("An interpolation \\( is not closed.");
            if (text) parts.push(text);
            text = "";
            parts.push(tokenize(source.slice(at + 2, end - 1)));
            at = end;
            continue;
          }
          const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", "/": "/" };
          if (escaped === "u") { text += String.fromCharCode(parseInt(source.slice(at + 2, at + 6), 16)); at += 6; continue; }
          if (!(escaped in escapes)) throw new ExpressionError(`\\${escaped} is not an escape a text may hold.`);
          text += escapes[escaped];
          at += 2;
          continue;
        }
        text += next;
        at += 1;
      }
      if (text || !parts.length) parts.push(text);
      tokens.push({ kind: "string", value: "", parts, at: start });
      continue;
    }
    if (char === "$" && /[A-Za-z_]/.test(source[at + 1] ?? "")) {
      const match = /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(at))!;
      tokens.push({ kind: "variable", value: match[0].slice(1), at: start });
      at += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(at))!;
      tokens.push({ kind: "ident", value: match[0], at: start });
      at += match[0].length;
      continue;
    }
    const punct = PUNCT.find((candidate) => source.startsWith(candidate, at));
    if (!punct) throw new ExpressionError(`"${char}" has no meaning in an expression.`);
    tokens.push({ kind: "punct", value: punct, at: start });
    at += punct.length;
  }
  tokens.push({ kind: "end", value: "", at });
  return tokens;
}

const KEYWORDS = new Set(["if", "then", "elif", "else", "end", "and", "or", "true", "false", "null"]);

/** Reads a jq expression into its tree. A mistake is an `ExpressionError` that says what is wrong. */
export function parse(source: string): Node {
  return parseTokens(tokenize(source));
}

function parseTokens(tokens: Token[]): Node {
  let position = 0;
  const peek = () => tokens[position];
  const next = () => tokens[position++];
  const is = (value: string, kind: Token["kind"] = "punct") => peek().kind === kind && peek().value === value;
  const expect = (value: string, kind: Token["kind"] = "punct") => {
    if (!is(value, kind)) throw new ExpressionError(peek().kind === "end" ? `The expression ends where "${value}" is expected.` : `"${value}" is expected where "${peek().value}" is.`);
    return next();
  };

  function pipe(): Node {
    const left = alternative();
    if (is("|")) { next(); return { type: "pipe", left, right: pipe() }; }
    return left;
  }
  function alternative(): Node {
    const left = or();
    if (is("//")) { next(); return { type: "binary", operator: "//", left, right: alternative() }; }
    return left;
  }
  function or(): Node {
    let left = and();
    while (is("or", "ident")) { next(); left = { type: "binary", operator: "or", left, right: and() }; }
    return left;
  }
  function and(): Node {
    let left = comparison();
    while (is("and", "ident")) { next(); left = { type: "binary", operator: "and", left, right: comparison() }; }
    return left;
  }
  function comparison(): Node {
    const left = additive();
    if (peek().kind === "punct" && ["==", "!=", "<", "<=", ">", ">="].includes(peek().value)) {
      const operator = next().value;
      return { type: "binary", operator, left, right: additive() };
    }
    return left;
  }
  function additive(): Node {
    let left = multiplicative();
    while (peek().kind === "punct" && (peek().value === "+" || peek().value === "-")) {
      const operator = next().value;
      left = { type: "binary", operator, left, right: multiplicative() };
    }
    return left;
  }
  function multiplicative(): Node {
    let left = unary();
    while (peek().kind === "punct" && ["*", "/", "%"].includes(peek().value)) {
      const operator = next().value;
      left = { type: "binary", operator, left, right: unary() };
    }
    return left;
  }
  function unary(): Node {
    if (is("-")) { next(); return { type: "negate", of: unary() }; }
    return postfix(primary());
  }
  /** `.name`, `."name"`, `.[expr]`, `[expr]`, `[]` and `?` after a value. */
  function postfix(of: Node): Node {
    for (;;) {
      if (is(".") && (tokens[position + 1].kind === "ident" || tokens[position + 1].kind === "string")) {
        next();
        of = field(of);
      } else if (is(".") && tokens[position + 1].kind === "punct" && tokens[position + 1].value === "[") {
        next();
      } else if (is("[")) {
        next();
        if (is("]")) { next(); of = { type: "iterate", of }; continue; }
        const index = pipe();
        expect("]");
        of = { type: "index", of, index };
      } else if (is("?")) {
        next();
        if (of.type === "field" || of.type === "index") of = { ...of, optional: true };
      } else return of;
    }
  }
  function field(of: Node): Node {
    const token = next();
    if (token.kind === "string") {
      if (token.parts!.some((part) => typeof part !== "string")) throw new ExpressionError("A field's name is plain text.");
      return { type: "field", of, name: token.parts!.join("") };
    }
    return { type: "field", of, name: token.value };
  }
  function primary(): Node {
    const token = peek();
    if (token.kind === "number") { next(); return { type: "literal", value: Number(token.value) }; }
    if (token.kind === "string") { next(); return text(token); }
    if (token.kind === "variable") { next(); return { type: "variable", name: token.value }; }
    if (token.kind === "punct") {
      if (token.value === ".") {
        next();
        if (peek().kind === "ident" || peek().kind === "string") return field({ type: "identity" });
        return { type: "identity" };
      }
      if (token.value === "(") { next(); const inner = pipe(); expect(")"); return inner; }
      if (token.value === "[") {
        next();
        const items: Node[] = [];
        if (!is("]")) {
          items.push(pipe());
          while (is(",")) { next(); items.push(pipe()); }
        }
        expect("]");
        return { type: "array", items };
      }
      if (token.value === "{") {
        next();
        const entries: { key: Node; value: Node }[] = [];
        while (!is("}")) {
          const keyToken = next();
          let key: Node;
          let shorthand: Node | undefined;
          if (keyToken.kind === "ident") { key = { type: "literal", value: keyToken.value }; shorthand = { type: "field", of: { type: "identity" }, name: keyToken.value }; }
          else if (keyToken.kind === "string") { key = text(keyToken); }
          else if (keyToken.kind === "variable") { key = { type: "literal", value: keyToken.value }; shorthand = { type: "variable", name: keyToken.value }; }
          else if (keyToken.kind === "punct" && keyToken.value === "(") { key = pipe(); expect(")"); }
          else throw new ExpressionError(`"${keyToken.value}" cannot name a field of an object.`);
          if (is(":")) { next(); entries.push({ key, value: alternative() }); }
          else if (shorthand) entries.push({ key, value: shorthand });
          else throw new ExpressionError("A field of an object needs a value after \":\".");
          if (!is(",")) break;
          next();
        }
        expect("}");
        return { type: "object", entries };
      }
    }
    if (token.kind === "ident") {
      next();
      if (token.value === "true" || token.value === "false") return { type: "literal", value: token.value === "true" };
      if (token.value === "null") return { type: "literal", value: null };
      if (token.value === "if") {
        const branches = [{ when: pipe(), then: (expect("then", "ident"), pipe()) }];
        while (is("elif", "ident")) { next(); branches.push({ when: pipe(), then: (expect("then", "ident"), pipe()) }); }
        let otherwise: Node | undefined;
        if (is("else", "ident")) { next(); otherwise = pipe(); }
        expect("end", "ident");
        return { type: "if", branches, ...(otherwise ? { otherwise } : {}) };
      }
      if (KEYWORDS.has(token.value)) throw new ExpressionError(`"${token.value}" cannot start a value.`);
      const args: Node[] = [];
      if (is("(")) {
        next();
        args.push(pipe());
        while (is(";")) { next(); args.push(pipe()); }
        expect(")");
      }
      if (!Object.hasOwn(FUNCTIONS, token.value)) throw new ExpressionError(`${token.value} is not a function a flow's expressions have.`);
      if (FUNCTIONS[token.value].arity !== args.length) throw new ExpressionError(`${token.value} takes ${FUNCTIONS[token.value].arity || "no"} argument${FUNCTIONS[token.value].arity === 1 ? "" : "s"}.`);
      return { type: "call", name: token.value, args };
    }
    throw new ExpressionError(token.kind === "end" ? "The expression ends where a value is expected." : `"${token.value}" is not where a value can start.`);
  }
  function text(token: Token): Node {
    const parts = token.parts!.map((part) => typeof part === "string" ? part : parseTokens(part));
    if (parts.every((part) => typeof part === "string")) return { type: "literal", value: parts.join("") };
    return { type: "string", parts };
  }

  const tree = pipe();
  if (peek().kind !== "end") throw new ExpressionError(`"${peek().value}" is not expected there.`);
  return tree;
}

/** What an expression is evaluated with: the value `.` stands for, and the variables `$name` reads. */
export interface Scope { input: unknown; variables: Record<string, unknown> }

const typeOf = (value: unknown) => value === null || value === undefined ? "null" : Array.isArray(value) ? "array" : typeof value;
const truthy = (value: unknown) => value !== false && value !== null && value !== undefined && value !== EMPTY;
const fail = (message: string): never => { throw new ExpressionError(message); };

function compare(left: unknown, right: unknown): number {
  const order = ["null", "boolean", "number", "string", "array", "object"];
  const [a, b] = [typeOf(left), typeOf(right)];
  if (a !== b) return order.indexOf(a) - order.indexOf(b);
  if (a === "number" || a === "boolean") return Number(left) - Number(right);
  if (a === "string") return (left as string) < (right as string) ? -1 : (left as string) > (right as string) ? 1 : 0;
  if (a === "array") {
    const [x, y] = [left as unknown[], right as unknown[]];
    for (let index = 0; index < Math.min(x.length, y.length); index++) { const found = compare(x[index], y[index]); if (found) return found; }
    return x.length - y.length;
  }
  if (a === "object") return compare(JSON.stringify(sortKeys(left)), JSON.stringify(sortKeys(right)));
  return 0;
}
const sortKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys((value as Record<string, unknown>)[key])])) : value;
const equal = (left: unknown, right: unknown) => compare(left, right) === 0;
const text = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value ?? null);

function add(left: unknown, right: unknown): unknown {
  if (left === null || left === undefined) return right ?? null;
  if (right === null || right === undefined) return left;
  if (typeof left === "number" && typeof right === "number") return left + right;
  if (typeof left === "string" && typeof right === "string") return left + right;
  if (Array.isArray(left) && Array.isArray(right)) return [...left, ...right];
  if (typeOf(left) === "object" && typeOf(right) === "object") return { ...(left as object), ...(right as object) };
  return fail(`A ${typeOf(left)} and a ${typeOf(right)} cannot be added.`);
}

const FUNCTIONS: Record<string, { arity: number; run: (input: unknown, args: Node[], scope: Scope) => unknown }> = {
  not: { arity: 0, run: (input) => !truthy(input) },
  length: { arity: 0, run: (input) => input === null || input === undefined ? 0 : typeof input === "string" || Array.isArray(input) ? input.length
    : typeof input === "number" ? Math.abs(input) : typeof input === "object" ? Object.keys(input).length : fail("A true or false has no length.") },
  keys: { arity: 0, run: (input) => Array.isArray(input) ? input.map((_item, index) => index) : typeOf(input) === "object" ? Object.keys(input as object).sort() : fail(`A ${typeOf(input)} has no keys.`) },
  values: { arity: 0, run: (input) => Array.isArray(input) ? input : typeOf(input) === "object" ? Object.values(input as object) : fail(`A ${typeOf(input)} has no values.`) },
  type: { arity: 0, run: (input) => typeOf(input) },
  tostring: { arity: 0, run: (input) => text(input) },
  tonumber: { arity: 0, run: (input) => typeof input === "number" ? input : typeof input === "string" && input.trim() !== "" && Number.isFinite(Number(input)) ? Number(input) : fail(`"${text(input)}" is not a number.`) },
  ascii_downcase: { arity: 0, run: (input) => typeof input === "string" ? input.toLowerCase() : fail("ascii_downcase works on text.") },
  ascii_upcase: { arity: 0, run: (input) => typeof input === "string" ? input.toUpperCase() : fail("ascii_upcase works on text.") },
  floor: { arity: 0, run: (input) => typeof input === "number" ? Math.floor(input) : fail("floor works on a number.") },
  ceil: { arity: 0, run: (input) => typeof input === "number" ? Math.ceil(input) : fail("ceil works on a number.") },
  round: { arity: 0, run: (input) => typeof input === "number" ? Math.round(input) : fail("round works on a number.") },
  abs: { arity: 0, run: (input) => typeof input === "number" ? Math.abs(input) : fail("abs works on a number.") },
  first: { arity: 0, run: (input) => Array.isArray(input) ? input[0] ?? null : fail("first works on a list.") },
  last: { arity: 0, run: (input) => Array.isArray(input) ? input[input.length - 1] ?? null : fail("last works on a list.") },
  reverse: { arity: 0, run: (input) => Array.isArray(input) ? [...input].reverse() : typeof input === "string" ? [...input].reverse().join("") : fail("reverse works on a list.") },
  sort: { arity: 0, run: (input) => Array.isArray(input) ? [...input].sort(compare) : fail("sort works on a list.") },
  unique: { arity: 0, run: (input) => Array.isArray(input) ? [...input].sort(compare).filter((item, index, all) => index === 0 || !equal(item, all[index - 1])) : fail("unique works on a list.") },
  add: { arity: 0, run: (input) => Array.isArray(input) ? input.reduce((sum: unknown, item) => add(sum, item), null) : fail("add works on a list.") },
  min: { arity: 0, run: (input) => Array.isArray(input) ? [...input].sort(compare)[0] ?? null : fail("min works on a list.") },
  max: { arity: 0, run: (input) => Array.isArray(input) ? [...input].sort(compare).at(-1) ?? null : fail("max works on a list.") },
  empty: { arity: 0, run: () => EMPTY },
  map: { arity: 1, run: (input, [f], scope) => Array.isArray(input) ? spread(input.map((item) => run(f, { ...scope, input: item }))) : fail("map works on a list.") },
  select: { arity: 1, run: (input, [f], scope) => truthy(run(f, { ...scope, input })) ? input : EMPTY },
  has: { arity: 1, run: (input, [key], scope) => { const name = run(key, scope); return Array.isArray(input) ? typeof name === "number" && name >= 0 && name < input.length : typeOf(input) === "object" ? Object.hasOwn(input as object, String(name)) : fail(`A ${typeOf(input)} has no fields.`); } },
  fromdateiso8601: { arity: 0, run: (input) => {
    if (typeof input === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(input)) {
      const ms = Date.parse(input);
      const canonical = input.includes(".") ? input : input.replace("Z", ".000Z");
      if (Number.isFinite(ms) && new Date(ms).toISOString() === canonical) return ms / 1000;
    }
    return fail("fromdateiso8601 needs a UTC instant.");
  } },
  contains: { arity: 1, run: (input, [value], scope) => contains(input, run(value, scope)) },
  startswith: { arity: 1, run: (input, [value], scope) => typeof input === "string" ? input.startsWith(String(run(value, scope))) : fail("startswith works on text.") },
  endswith: { arity: 1, run: (input, [value], scope) => typeof input === "string" ? input.endsWith(String(run(value, scope))) : fail("endswith works on text.") },
  ltrimstr: { arity: 1, run: (input, [value], scope) => { const prefix = String(run(value, scope)); return typeof input === "string" && input.startsWith(prefix) ? input.slice(prefix.length) : input; } },
  rtrimstr: { arity: 1, run: (input, [value], scope) => { const suffix = String(run(value, scope)); return typeof input === "string" && suffix && input.endsWith(suffix) ? input.slice(0, -suffix.length) : input; } },
  test: { arity: 1, run: (input, [pattern], scope) => {
    if (typeof input !== "string") return fail("test works on text.");
    const source = String(run(pattern, scope));
    const prefix = source.startsWith("^");
    const suffix = source.endsWith("$");
    const literal = source.slice(prefix ? 1 : 0, suffix ? -1 : undefined);
    if ([...literal].some((char) => ".^$*+?()[]{}|\\".includes(char))) return fail("test supports literal text with optional start and end anchors.");
    if (prefix && suffix) return input === literal;
    if (prefix) return input.startsWith(literal);
    if (suffix) return input.endsWith(literal);
    return input.includes(literal);
  } },
  split: { arity: 1, run: (input, [separator], scope) => typeof input === "string" ? input.split(String(run(separator, scope))) : fail("split works on text.") },
  join: { arity: 1, run: (input, [separator], scope) => Array.isArray(input) ? input.map((item) => item === null ? "" : text(item)).join(String(run(separator, scope))) : fail("join works on a list.") },
};

function contains(container: unknown, value: unknown): boolean {
  if (typeof container === "string" && typeof value === "string") return container.includes(value);
  if (Array.isArray(container) && Array.isArray(value)) return value.every((item) => container.some((entry) => contains(entry, item)));
  if (typeOf(container) === "object" && typeOf(value) === "object") {
    return Object.entries(value as object).every(([key, item]) => Object.hasOwn(container as object, key) && contains((container as Record<string, unknown>)[key], item));
  }
  if (typeOf(container) === typeOf(value)) return equal(container, value);
  return fail(`A ${typeOf(container)} cannot contain a ${typeOf(value)}.`);
}

function run(node: Node, scope: Scope): unknown {
  switch (node.type) {
    case "identity": return scope.input;
    case "variable":
      if (!Object.hasOwn(scope.variables, node.name)) return fail(`$${node.name} is not defined here.`);
      return scope.variables[node.name];
    case "literal": return node.value;
    case "string": return node.parts.map((part) => typeof part === "string" ? part : text(run(part, scope))).join("");
    case "field": {
      const of = one(run(node.of, scope));
      if (of === null || of === undefined) return null;
      if (typeOf(of) !== "object") return node.optional ? null : fail(`A ${typeOf(of)} has no field ${node.name}.`);
      return Object.hasOwn(of as object, node.name) ? (of as Record<string, unknown>)[node.name] : null;
    }
    case "index": {
      const of = one(run(node.of, scope));
      const index = one(run(node.index, scope));
      if (of === null || of === undefined) return null;
      if (typeof index === "string") {
        if (typeOf(of) !== "object") return node.optional ? null : fail(`A ${typeOf(of)} has no field ${index}.`);
        return Object.hasOwn(of as object, index) ? (of as Record<string, unknown>)[index] : null;
      }
      if (typeof index === "number" && Array.isArray(of)) return of[index < 0 ? of.length + Math.trunc(index) : Math.trunc(index)] ?? null;
      return node.optional ? null : fail(`A ${typeOf(of)} cannot be read at ${text(index)}.`);
    }
    case "iterate": {
      const of = one(run(node.of, scope));
      return new Stream(Array.isArray(of) ? of : typeOf(of) === "object" ? Object.values(of as object) : fail(`A ${typeOf(of)} has nothing to go through.`));
    }
    case "array": return spread(node.items.map((item) => run(item, scope)));
    case "object": return Object.fromEntries(node.entries.map(({ key, value }) => {
      const name = run(key, scope);
      if (typeof name !== "string") return fail("A field's name is text.");
      return [name, run(value, scope)];
    }));
    case "pipe": {
      const left = run(node.left, scope);
      if (left instanceof Stream) return new Stream(spread(left.values.map((value) => run(node.right, { ...scope, input: value }))));
      return left === EMPTY ? EMPTY : run(node.right, { ...scope, input: left });
    }
    case "negate": {
      const value = run(node.of, scope);
      return typeof value === "number" ? -value : fail("Only a number can be made negative.");
    }
    case "if": {
      for (const branch of node.branches) if (truthy(run(branch.when, scope))) return run(branch.then, scope);
      return node.otherwise ? run(node.otherwise, scope) : scope.input;
    }
    case "call": return FUNCTIONS[node.name].run(one(scope.input), node.args, scope);
    case "binary": {
      if (node.operator === "and") return truthy(run(node.left, scope)) && truthy(run(node.right, scope));
      if (node.operator === "or") return truthy(run(node.left, scope)) || truthy(run(node.right, scope));
      if (node.operator === "//") { const left = run(node.left, scope); return truthy(left) ? left : run(node.right, scope); }
      const left = one(run(node.left, scope));
      const right = one(run(node.right, scope));
      switch (node.operator) {
        case "==": return equal(left, right);
        case "!=": return !equal(left, right);
        case "<": return compare(left, right) < 0;
        case "<=": return compare(left, right) <= 0;
        case ">": return compare(left, right) > 0;
        case ">=": return compare(left, right) >= 0;
        case "+": return add(left, right);
        case "-":
          if (typeof left === "number" && typeof right === "number") return left - right;
          if (Array.isArray(left) && Array.isArray(right)) return left.filter((item) => !right.some((other) => equal(item, other)));
          return fail(`A ${typeOf(right)} cannot be taken from a ${typeOf(left)}.`);
        case "*":
          if (typeof left === "number" && typeof right === "number") return left * right;
          return fail(`A ${typeOf(left)} and a ${typeOf(right)} cannot be multiplied.`);
        case "/":
          if (typeof left === "number" && typeof right === "number") return right === 0 ? fail("A number cannot be divided by zero.") : left / right;
          if (typeof left === "string" && typeof right === "string") return left.split(right);
          return fail(`A ${typeOf(left)} cannot be divided by a ${typeOf(right)}.`);
        case "%":
          if (typeof left === "number" && typeof right === "number") return right === 0 ? fail("A number cannot be divided by zero.") : Math.trunc(left) % Math.trunc(right);
          return fail("% works on numbers.");
      }
    }
  }
  return fail("The expression cannot be evaluated.");
}

/** Evaluates a parsed expression. An `ExpressionError` says what went wrong. */
export function evaluate(node: Node, scope: Scope): unknown {
  const value = one(run(node, scope));
  return value === EMPTY || value === undefined ? null : value;
}

/** Evaluates `${ … }` in a value of a definition, all the way down: a string that is one becomes what it yields. */
export function resolve(value: unknown, scope: Scope): unknown {
  if (isExpression(value)) return evaluate(parse(expressionBody(value)), scope);
  if (Array.isArray(value)) return value.map((item) => resolve(item, scope));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, scope)]));
  return value;
}

/** A path read from a variable, as `$context.extract.amount` is `{ variable: "context", path: ["extract", "amount"] }`. */
export interface Reference { variable: string; path: (string | number)[] }

/** The plain path a node reads, when it is only that: a variable and fields or fixed indexes after it. */
export function pathOf(node: Node): Reference | undefined {
  const path: (string | number)[] = [];
  let current: Node = node;
  for (;;) {
    if (current.type === "field") { path.unshift(current.name); current = current.of; continue; }
    if (current.type === "index" && current.index.type === "literal" && (typeof current.index.value === "number" || typeof current.index.value === "string")) {
      path.unshift(current.index.value as string | number);
      current = current.of;
      continue;
    }
    if (current.type === "variable") return { variable: current.name, path };
    return undefined;
  }
}

/** Every variable path an expression reads, for checking that each is there on every path to the step. */
export function references(node: Node): Reference[] {
  const found: Reference[] = [];
  const visit = (current: Node, inPipe: boolean): void => {
    const path = pathOf(current);
    if (path) { found.push(path); return; }
    switch (current.type) {
      case "field": case "index": visit(current.of, inPipe); if (current.type === "index") visit(current.index, inPipe); return;
      case "iterate": case "negate": visit(current.of, inPipe); return;
      case "string": for (const part of current.parts) if (typeof part !== "string") visit(part, inPipe); return;
      case "array": for (const item of current.items) visit(item, inPipe); return;
      case "object": for (const entry of current.entries) { visit(entry.key, inPipe); visit(entry.value, inPipe); } return;
      case "pipe": visit(current.left, inPipe); visit(current.right, true); return;
      case "binary": visit(current.left, inPipe); visit(current.right, inPipe); return;
      case "if": for (const branch of current.branches) { visit(branch.when, inPipe); visit(branch.then, inPipe); } if (current.otherwise) visit(current.otherwise, inPipe); return;
      case "call": for (const arg of current.args) visit(arg, true); return;
      default: return;
    }
  };
  visit(node, false);
  return found;
}

/** A reference written back as jq. */
export function writePath({ variable, path }: Reference) {
  return `$${variable}${path.map((part) => typeof part === "number" ? `[${part}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`).join("")}`;
}

/** A piece of a value as the editor shows it: text, or a variable chip. */
export type Piece = string | Reference;

/**
 * A value of a step's input as pieces: plain text, one chip, or text with chips in it. A value the editor cannot
 * show that way, such as a computation, answers undefined and is shown as the expression it is.
 */
export function piecesOf(value: unknown): Piece[] | undefined {
  if (typeof value !== "string") return undefined;
  if (!isExpression(value)) return value ? [value] : [];
  let node: Node;
  try { node = parse(expressionBody(value)); } catch { return undefined; }
  const path = pathOf(node);
  if (path) return [path];
  if (node.type === "string") {
    const pieces: Piece[] = [];
    for (const part of node.parts) {
      if (typeof part === "string") { pieces.push(part); continue; }
      const inner = pathOf(part);
      if (!inner) return undefined;
      pieces.push(inner);
    }
    return pieces;
  }
  return undefined;
}

/** Pieces written as the value a definition keeps: text as it is, one chip as `${ path }`, a mix as a jq text. */
export function valueOf(pieces: Piece[]): string {
  if (pieces.every((piece) => typeof piece === "string")) return pieces.join("");
  if (pieces.length === 1) return `\${ ${writePath(pieces[0] as Reference)} }`;
  const body = pieces.map((piece) => typeof piece === "string" ? JSON.stringify(piece).slice(1, -1) : `\\(${writePath(piece)})`).join("");
  return `\${ "${body}" }`;
}
