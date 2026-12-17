import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Dynamic groups (BP57 Step C; Part A.3.3; ROL-BP-AT-05):
 * - Restricted, typed expression AST plus a safe CEL-compatible parser/printer (zero eval, zero ReDoS,
 *   bounded depth & node count).
 * - Rules evaluate ONLY non-self-editable organization attributes:
 *     `department`, `department_and_below`, `title`, `manager`, `costCenter`, `location`,
 *     `employeeType`, `memberOf`, and admin-managed `custom.<key>`.
 * - Pure validation, reference extraction, CEL round-tripping, and evaluation live here so both server
 *   and Admin UI share identical semantics.
 */

export const DYNAMIC_GROUP_MAX_DEPTH = 6;
export const DYNAMIC_GROUP_MAX_NODES = 50;
export const DYNAMIC_GROUP_MAX_EXPRESSION_LENGTH = 4096;
export const DYNAMIC_GROUP_MAX_IN_VALUES = 100;
export const DYNAMIC_GROUP_MAX_VALUE_LENGTH = 200;
export const DYNAMIC_GROUP_CUSTOM_KEY_PATTERN = /^[a-z][a-z0-9_]{1,47}$/;
/** JavaScript Object.prototype keys strictly forbidden as custom attribute names (defense against prototype lookup). */
export const RESERVED_CUSTOM_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Built-in non-self-editable attributes permitted inside dynamic group membership rules. */
export const dynamicGroupBuiltInAttributes = [
  "department",
  "department_and_below",
  "title",
  "manager",
  "costCenter",
  "location",
  "employeeType",
  "memberOf",
] as const;
export type DynamicGroupBuiltInAttribute = (typeof dynamicGroupBuiltInAttributes)[number];

/** Leaf comparison operators permitted inside dynamic group membership rules. */
export const dynamicGroupLeafOperators = ["eq", "neq", "in", "contains", "startsWith", "exists"] as const;
export type DynamicGroupLeafOperator = (typeof dynamicGroupLeafOperators)[number];

/** Combinator operators permitted inside dynamic group membership rules. */
export const dynamicGroupCombinatorOperators = ["and", "or", "not"] as const;
export type DynamicGroupCombinatorOperator = (typeof dynamicGroupCombinatorOperators)[number];

export type DynamicGroupScalar = string | number | boolean;

/** Restricted typed AST for dynamic group membership rules. */
export type DynamicGroupRule =
  | { op: "and"; rules: DynamicGroupRule[] }
  | { op: "or"; rules: DynamicGroupRule[] }
  | { op: "not"; rule: DynamicGroupRule }
  | { op: "eq" | "neq" | "contains" | "startsWith"; attribute: string; value: DynamicGroupScalar }
  | { op: "in"; attribute: string; values: DynamicGroupScalar[] }
  | { op: "exists"; attribute: string };

/** Stored rule record attached to a `kind === "dynamic"` workspace group. */
export interface DynamicGroupRuleRecord {
  groupId: string;
  workspaceId: string;
  rule: DynamicGroupRule;
  expression: string;
  lastEvaluatedAt?: number;
  memberCount: number;
  updatedAt: number;
  updatedBy: string;
}

/** Admin-managed custom attribute stored for a member (strictly non-self-editable). */
export interface MemberCustomAttribute {
  workspaceId: string;
  userId: string;
  key: string;
  value: DynamicGroupScalar;
  updatedAt: number;
  updatedBy: string;
}

/** Directory context of one active non-guest member used to evaluate dynamic group rules. */
export interface DynamicGroupMemberContext {
  userId: string;
  name: string;
  email?: string;
  title?: string;
  managerId?: string;
  costCenter?: string;
  location?: string;
  employeeType?: string;
  /** Exact department IDs assigned to the member (primary + secondary). */
  departmentIds: ReadonlySet<string>;
  /** Exact Google-style department display paths assigned to the member (e.g. `/Sales/East`). */
  departmentPaths: readonly string[];
  /** Union of the member's department IDs and all their ancestor department IDs. */
  ancestorDepartmentIds: ReadonlySet<string>;
  /** Union of the member's department display paths and all ancestor display paths (e.g. `/Sales`, `/Sales/East`). */
  ancestorDepartmentPaths: ReadonlySet<string>;
  /** Group IDs this member belongs to (direct or nested standard/department/earlier dynamic groups). */
  groupIds: ReadonlySet<string>;
  /** Non-self-editable admin-managed custom attributes keyed by attribute key. */
  customAttributes: Readonly<Record<string, DynamicGroupScalar>>;
}

export interface DynamicGroupRuleValidationResult {
  ok: boolean;
  errors: string[];
  nodeCount: number;
  maxDepth: number;
}

export interface DynamicGroupRuleReferences {
  attributes: Set<string>;
  customKeys: Set<string>;
  referencedGroupIds: Set<string>;
  referencedDepartments: Set<string>;
}

/** Returns true when `attribute` is an allowed non-self-editable built-in attribute or `custom.<key>`. */
export function isValidDynamicGroupAttribute(attribute: string): boolean {
  if (typeof attribute !== "string") return false;
  if ((dynamicGroupBuiltInAttributes as readonly string[]).includes(attribute)) return true;
  if (attribute.startsWith("custom.")) {
    const key = attribute.slice("custom.".length);
    return DYNAMIC_GROUP_CUSTOM_KEY_PATTERN.test(key) && !RESERVED_CUSTOM_ATTRIBUTE_KEYS.has(key);
  }
  return false;
}

/** Extracts the `<key>` from a `custom.<key>` attribute name, or undefined for built-in attributes. */
export function customKeyOfAttribute(attribute: string): string | undefined {
  if (!attribute.startsWith("custom.")) return undefined;
  const key = attribute.slice("custom.".length);
  if (!DYNAMIC_GROUP_CUSTOM_KEY_PATTERN.test(key) || RESERVED_CUSTOM_ATTRIBUTE_KEYS.has(key)) return undefined;
  return key;
}

function isScalar(value: unknown): value is DynamicGroupScalar {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= DYNAMIC_GROUP_MAX_VALUE_LENGTH;
  return false;
}

/** Validates a dynamic group rule AST, enforcing bounded depth, node count, operators and non-self-editable attributes. */
export function validateDynamicGroupRule(rule: unknown): DynamicGroupRuleValidationResult {
  const errors: string[] = [];
  let nodeCount = 0;
  let maxDepth = 0;

  const visit = (node: unknown, depth: number, path: string): void => {
    if (depth > maxDepth) maxDepth = depth;
    nodeCount += 1;
    if (depth > DYNAMIC_GROUP_MAX_DEPTH) {
      errors.push(`${path}: rule nesting depth exceeds maximum ${DYNAMIC_GROUP_MAX_DEPTH}`);
      return;
    }
    if (nodeCount > DYNAMIC_GROUP_MAX_NODES) {
      errors.push(`${path}: rule node count exceeds maximum ${DYNAMIC_GROUP_MAX_NODES}`);
      return;
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      errors.push(`${path}: rule node must be an object`);
      return;
    }
    const obj = node as Record<string, unknown>;
    const op = obj.op;
    if (op === "and" || op === "or") {
      if (!Array.isArray(obj.rules) || obj.rules.length === 0) {
        errors.push(`${path}: "${op}" requires a non-empty rules array`);
        return;
      }
      obj.rules.forEach((child, idx) => visit(child, depth + 1, `${path}.rules[${idx}]`));
      return;
    }
    if (op === "not") {
      if (!obj.rule) {
        errors.push(`${path}: "not" requires a child rule`);
        return;
      }
      visit(obj.rule, depth + 1, `${path}.rule`);
      return;
    }
    if (typeof op !== "string" || !(dynamicGroupLeafOperators as readonly string[]).includes(op)) {
      errors.push(`${path}: unsupported operator "${String(op)}"`);
      return;
    }
    const attribute = obj.attribute;
    if (typeof attribute !== "string" || !isValidDynamicGroupAttribute(attribute)) {
      errors.push(`${path}: attribute "${String(attribute)}" is not an allowed non-self-editable attribute`);
      return;
    }
    if (op === "exists") {
      return;
    }
    if (op === "in") {
      if (!Array.isArray(obj.values) || obj.values.length === 0) {
        errors.push(`${path}: "in" requires a non-empty values array`);
        return;
      }
      if (obj.values.length > DYNAMIC_GROUP_MAX_IN_VALUES) {
        errors.push(`${path}: "in" list exceeds maximum ${DYNAMIC_GROUP_MAX_IN_VALUES} values`);
        return;
      }
      for (let i = 0; i < obj.values.length; i += 1) {
        if (!isScalar(obj.values[i])) {
          errors.push(`${path}.values[${i}]: value must be a bounded string, finite number, or boolean`);
        }
      }
      return;
    }
    if (op === "contains" || op === "startsWith") {
      if (typeof obj.value !== "string" || obj.value.length === 0 || obj.value.length > DYNAMIC_GROUP_MAX_VALUE_LENGTH) {
        errors.push(`${path}: "${op}" requires a non-empty string value up to ${DYNAMIC_GROUP_MAX_VALUE_LENGTH} characters`);
        return;
      }
      if (attribute === "memberOf") {
        errors.push(`${path}: "${op}" is not supported on memberOf; use eq, neq, in, or exists`);
      }
      return;
    }
    if (op === "eq" || op === "neq") {
      if (!isScalar(obj.value)) {
        errors.push(`${path}: "${op}" requires a string, finite number, or boolean value`);
      }
    }
  };

  visit(rule, 1, "rule");
  return { ok: errors.length === 0, errors, nodeCount, maxDepth };
}

/** Collects every attribute, custom attribute key, group ID, and department referenced by a validated rule AST. */
export function extractRuleReferences(rule: DynamicGroupRule): DynamicGroupRuleReferences {
  const attributes = new Set<string>();
  const customKeys = new Set<string>();
  const referencedGroupIds = new Set<string>();
  const referencedDepartments = new Set<string>();

  const visit = (node: DynamicGroupRule): void => {
    if (node.op === "and" || node.op === "or") {
      for (const child of node.rules) visit(child);
      return;
    }
    if (node.op === "not") {
      visit(node.rule);
      return;
    }
    attributes.add(node.attribute);
    const customKey = customKeyOfAttribute(node.attribute);
    if (customKey) customKeys.add(customKey);

    const values: DynamicGroupScalar[] = node.op === "in"
      ? node.values
      : node.op === "exists"
        ? []
        : [node.value];
    if (node.attribute === "memberOf") {
      for (const val of values) {
        if (typeof val === "string" && val.trim()) referencedGroupIds.add(val.trim());
      }
    } else if (node.attribute === "department" || node.attribute === "department_and_below") {
      for (const val of values) {
        if (typeof val === "string" && val.trim()) referencedDepartments.add(val.trim());
      }
    }
  };

  visit(rule);
  return { attributes, customKeys, referencedGroupIds, referencedDepartments };
}

// Safe CEL-compatible tokenizer, recursive-descent parser, and canonical printer (zero eval, zero regex backtracking)

type CelToken =
  | { kind: "ident"; value: string; pos: number }
  | { kind: "string"; value: string; pos: number }
  | { kind: "number"; value: number; pos: number }
  | { kind: "boolean"; value: boolean; pos: number }
  | { kind: "op"; value: "&&" | "||" | "!" | "==" | "!="; pos: number }
  | { kind: "punct"; value: "(" | ")" | "[" | "]" | "," | "."; pos: number }
  | { kind: "eof"; pos: number };

function tokenizeCel(input: string): { ok: true; tokens: CelToken[] } | { ok: false; error: string } {
  if (input.length > DYNAMIC_GROUP_MAX_EXPRESSION_LENGTH) {
    return { ok: false, error: `Expression exceeds maximum length of ${DYNAMIC_GROUP_MAX_EXPRESSION_LENGTH} characters.` };
  }
  const tokens: CelToken[] = [];
  let i = 0;
  const len = input.length;

  const isIdentStart = (ch: string) => (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
  const isIdentPart = (ch: string) => isIdentStart(ch) || (ch >= "0" && ch <= "9");
  const isDigit = (ch: string) => ch >= "0" && ch <= "9";

  while (i < len) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    const start = i;
    if (ch === "&" && input[i + 1] === "&") {
      tokens.push({ kind: "op", value: "&&", pos: start });
      i += 2;
      continue;
    }
    if (ch === "|" && input[i + 1] === "|") {
      tokens.push({ kind: "op", value: "||", pos: start });
      i += 2;
      continue;
    }
    if (ch === "=" && input[i + 1] === "=") {
      tokens.push({ kind: "op", value: "==", pos: start });
      i += 2;
      continue;
    }
    if (ch === "!" && input[i + 1] === "=") {
      tokens.push({ kind: "op", value: "!=", pos: start });
      i += 2;
      continue;
    }
    if (ch === "!") {
      tokens.push({ kind: "op", value: "!", pos: start });
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "," || ch === ".") {
      tokens.push({ kind: "punct", value: ch, pos: start });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let out = "";
      let closed = false;
      while (i < len) {
        const cur = input[i]!;
        if (cur === "\\") {
          i += 1;
          if (i >= len) return { ok: false, error: `Unterminated escape sequence at position ${start}.` };
          const esc = input[i]!;
          if (esc === "n") out += "\n";
          else if (esc === "t") out += "\t";
          else if (esc === "r") out += "\r";
          else if (esc === "\\" || esc === '"' || esc === "'") out += esc;
          else return { ok: false, error: `Unsupported escape \\${esc} at position ${i}.` };
          i += 1;
        } else if (cur === quote) {
          closed = true;
          i += 1;
          break;
        } else {
          out += cur;
          i += 1;
        }
      }
      if (!closed) return { ok: false, error: `Unterminated string literal starting at position ${start}.` };
      tokens.push({ kind: "string", value: out, pos: start });
      continue;
    }
    if (isDigit(ch) || (ch === "-" && i + 1 < len && isDigit(input[i + 1]!))) {
      let end = i + (ch === "-" ? 1 : 0);
      while (end < len && isDigit(input[end]!)) end += 1;
      if (end < len && input[end] === "." && end + 1 < len && isDigit(input[end + 1]!)) {
        end += 1;
        while (end < len && isDigit(input[end]!)) end += 1;
      }
      const num = Number(input.slice(start, end));
      if (!Number.isFinite(num)) return { ok: false, error: `Invalid number at position ${start}.` };
      tokens.push({ kind: "number", value: num, pos: start });
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentPart(input[end]!)) end += 1;
      const word = input.slice(start, end);
      const lower = word.toLowerCase();
      if (word === "true") tokens.push({ kind: "boolean", value: true, pos: start });
      else if (word === "false") tokens.push({ kind: "boolean", value: false, pos: start });
      else if (lower === "and") tokens.push({ kind: "op", value: "&&", pos: start });
      else if (lower === "or") tokens.push({ kind: "op", value: "||", pos: start });
      else if (lower === "not") tokens.push({ kind: "op", value: "!", pos: start });
      else tokens.push({ kind: "ident", value: word, pos: start });
      i = end;
      continue;
    }
    return { ok: false, error: `Unexpected character "${ch}" at position ${start}.` };
  }

  tokens.push({ kind: "eof", pos: len });
  return { ok: true, tokens };
}

/**
 * Parses a human-readable CEL-compatible dynamic group expression into a validated `DynamicGroupRule` AST.
 * Examples:
 *   - `title == "Sales manager"`
 *   - `department_and_below == "/Sales" && employeeType in ["full_time", "contractor"]`
 *   - `has(custom.clearance) && !memberOf == "grp-1"`
 *   - `title.contains("Manager") || title.startsWith("Director")`
 */
export function parseDynamicRuleCel(
  expression: string,
): { ok: true; rule: DynamicGroupRule } | { ok: false; error: string } {
  if (typeof expression !== "string" || !expression.trim()) {
    return { ok: false, error: "Dynamic group rule expression cannot be empty." };
  }
  const tokenized = tokenizeCel(expression.trim());
  if (!tokenized.ok) return tokenized;
  const { tokens } = tokenized;
  let cursor = 0;

  const peek = (offset = 0): CelToken => tokens[Math.min(cursor + offset, tokens.length - 1)]!;
  const consume = (): CelToken => {
    const tok = peek();
    if (cursor < tokens.length - 1) cursor += 1;
    return tok;
  };
  const fail = (message: string): never => {
    throw new Error(message);
  };

  const expectPunct = (value: "(" | ")" | "[" | "]" | "," | "."): void => {
    const tok = consume();
    if (tok.kind !== "punct" || tok.value !== value) {
      fail(`Expected "${value}" at position ${tok.pos}.`);
    }
  };
  const isPunct = (tok: CelToken, value: "(" | ")" | "[" | "]" | "," | "."): boolean =>
    tok.kind === "punct" && tok.value === value;
  const isOp = (tok: CelToken, value: "&&" | "||" | "==" | "!=" | "!"): boolean =>
    tok.kind === "op" && tok.value === value;

  const parseScalar = (): DynamicGroupScalar => {
    const tok = consume();
    if (tok.kind === "string" || tok.kind === "number" || tok.kind === "boolean") return tok.value;
    return fail(`Expected string, number, or boolean literal at position ${tok.pos}.`);
  };

  const parseAttribute = (): string => {
    const first = consume();
    if (first.kind !== "ident") return fail(`Expected attribute name at position ${first.pos}.`);
    const parts = [first.value];
    while (isPunct(peek(), ".")) {
      // Stop before method calls like `.contains(` or `.startsWith(`
      const next = peek(1);
      const after = peek(2);
      if (
        next.kind === "ident" &&
        (next.value === "contains" || next.value === "startsWith") &&
        isPunct(after, "(")
      ) {
        break;
      }
      consume(); // '.'
      const seg = consume();
      if (seg.kind !== "ident") return fail(`Expected identifier after "." at position ${seg.pos}.`);
      parts.push(seg.value);
    }
    if (parts[0] === "user" && parts.length >= 2) {
      parts.shift();
    }
    return parts.join(".");
  };

  const parsePrimary = (depth: number): DynamicGroupRule => {
    if (depth > DYNAMIC_GROUP_MAX_DEPTH + 2) {
      return fail(`Rule nesting depth exceeds maximum ${DYNAMIC_GROUP_MAX_DEPTH}.`);
    }
    const tok = peek();
    if (isPunct(tok, "(")) {
      consume();
      const inner = parseOr(depth + 1);
      expectPunct(")");
      return inner;
    }
    if (tok.kind === "ident" && tok.value === "has" && isPunct(peek(1), "(")) {
      consume(); // has
      expectPunct("(");
      const attribute = parseAttribute();
      expectPunct(")");
      return { op: "exists", attribute };
    }
    const attribute = parseAttribute();
    const next = peek();
    if (isPunct(next, ".")) {
      consume();
      const method = consume();
      if (method.kind !== "ident" || (method.value !== "contains" && method.value !== "startsWith")) {
        return fail(`Unsupported method ".${method.kind === "ident" ? method.value : ""}" at position ${method.pos}.`);
      }
      expectPunct("(");
      const val = parseScalar();
      if (typeof val !== "string") return fail(`Method "${method.value}" requires a string literal argument.`);
      expectPunct(")");
      return { op: method.value, attribute, value: val };
    }
    if (next.kind === "op" && (next.value === "==" || next.value === "!=")) {
      consume();
      const value = parseScalar();
      return { op: next.value === "==" ? "eq" : "neq", attribute, value };
    }
    if (next.kind === "ident" && next.value.toLowerCase() === "in") {
      consume();
      expectPunct("[");
      const values: DynamicGroupScalar[] = [];
      if (!isPunct(peek(), "]")) {
        values.push(parseScalar());
        while (isPunct(peek(), ",")) {
          consume();
          values.push(parseScalar());
        }
      }
      expectPunct("]");
      return { op: "in", attribute, values };
    }
    return fail(`Expected comparison operator (==, !=, in, .contains, .startsWith) after "${attribute}" at position ${next.pos}.`);
  };

  const parseUnary = (depth: number): DynamicGroupRule => {
    if (depth > DYNAMIC_GROUP_MAX_DEPTH + 2) {
      return fail(`Rule nesting depth exceeds maximum ${DYNAMIC_GROUP_MAX_DEPTH}.`);
    }
    const tok = peek();
    if (isOp(tok, "!")) {
      consume();
      return { op: "not", rule: parseUnary(depth + 1) };
    }
    return parsePrimary(depth);
  };

  const parseAnd = (depth: number): DynamicGroupRule => {
    const parts: DynamicGroupRule[] = [parseUnary(depth)];
    while (isOp(peek(), "&&")) {
      consume();
      parts.push(parseUnary(depth));
    }
    return parts.length === 1 ? parts[0]! : { op: "and", rules: parts };
  };

  const parseOr = (depth: number): DynamicGroupRule => {
    const parts: DynamicGroupRule[] = [parseAnd(depth)];
    while (isOp(peek(), "||")) {
      consume();
      parts.push(parseAnd(depth));
    }
    return parts.length === 1 ? parts[0]! : { op: "or", rules: parts };
  };

  try {
    const rule = parseOr(1);
    const trailing = peek();
    if (trailing.kind !== "eof") {
      return { ok: false, error: `Unexpected token at position ${trailing.pos}.` };
    }
    const validation = validateDynamicGroupRule(rule);
    if (!validation.ok) {
      return { ok: false, error: validation.errors.join("; ") };
    }
    return { ok: true, rule };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function formatCelScalar(value: DynamicGroupScalar): string {
  if (typeof value === "string") {
    return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t")}"`;
  }
  return String(value);
}

/** Formats a `DynamicGroupRule` AST as a canonical, human-readable CEL-compatible expression. */
export function formatDynamicRuleCel(rule: DynamicGroupRule): string {
  const format = (node: DynamicGroupRule, parentPrec: number): string => {
    switch (node.op) {
      case "or": {
        const text = node.rules.map((child) => format(child, 1)).join(" || ");
        return parentPrec > 1 ? `(${text})` : text;
      }
      case "and": {
        const text = node.rules.map((child) => format(child, 2)).join(" && ");
        return parentPrec > 2 ? `(${text})` : text;
      }
      case "not": {
        const child = node.rule;
        const inner = format(child, 3);
        const needsParens = child.op === "eq" || child.op === "neq" || child.op === "in" || child.op === "and" || child.op === "or";
        return needsParens && !inner.startsWith("(") ? `!(${inner})` : `!${inner}`;
      }
      case "exists":
        return `has(${node.attribute})`;
      case "eq":
        return `${node.attribute} == ${formatCelScalar(node.value)}`;
      case "neq":
        return `${node.attribute} != ${formatCelScalar(node.value)}`;
      case "in":
        return `${node.attribute} in [${node.values.map(formatCelScalar).join(", ")}]`;
      case "contains":
        return `${node.attribute}.contains(${formatCelScalar(node.value)})`;
      case "startsWith":
        return `${node.attribute}.startsWith(${formatCelScalar(node.value)})`;
    }
  };
  return format(rule, 0);
}

// Pure Rule Evaluation

function normalizeCompare(value: DynamicGroupScalar, caseInsensitive: boolean): DynamicGroupScalar {
  return caseInsensitive && typeof value === "string" ? value.trim().toLowerCase() : value;
}

function scalarValuesForAttribute(
  attribute: string,
  member: DynamicGroupMemberContext,
): { values: DynamicGroupScalar[]; caseInsensitive: boolean } {
  switch (attribute) {
    case "department": {
      const vals: string[] = [...member.departmentIds, ...member.departmentPaths];
      return { values: vals, caseInsensitive: true };
    }
    case "department_and_below": {
      const vals: string[] = [...member.ancestorDepartmentIds, ...member.ancestorDepartmentPaths];
      return { values: vals, caseInsensitive: true };
    }
    case "title":
      return { values: member.title !== undefined && member.title !== "" ? [member.title] : [], caseInsensitive: true };
    case "manager":
      return { values: member.managerId !== undefined && member.managerId !== "" ? [member.managerId] : [], caseInsensitive: false };
    case "costCenter":
      return { values: member.costCenter !== undefined && member.costCenter !== "" ? [member.costCenter] : [], caseInsensitive: true };
    case "location":
      return { values: member.location !== undefined && member.location !== "" ? [member.location] : [], caseInsensitive: true };
    case "employeeType":
      return { values: member.employeeType !== undefined && member.employeeType !== "" ? [member.employeeType] : [], caseInsensitive: true };
    case "memberOf":
      return { values: [...member.groupIds], caseInsensitive: false };
    default: {
      const customKey = customKeyOfAttribute(attribute);
      if (!customKey || !Object.hasOwn(member.customAttributes, customKey)) return { values: [], caseInsensitive: true };
      const val = member.customAttributes[customKey];
      return { values: val !== undefined && val !== "" ? [val] : [], caseInsensitive: true };
    }
  }
}

/** Evaluates a validated `DynamicGroupRule` against one active non-guest member context. */
export function evaluateDynamicGroupRule(rule: DynamicGroupRule, member: DynamicGroupMemberContext): boolean {
  switch (rule.op) {
    case "and":
      return rule.rules.every((child) => evaluateDynamicGroupRule(child, member));
    case "or":
      return rule.rules.some((child) => evaluateDynamicGroupRule(child, member));
    case "not":
      return !evaluateDynamicGroupRule(rule.rule, member);
    case "exists": {
      const { values } = scalarValuesForAttribute(rule.attribute, member);
      return values.length > 0;
    }
    case "eq": {
      const { values, caseInsensitive } = scalarValuesForAttribute(rule.attribute, member);
      const target = normalizeCompare(rule.value, caseInsensitive);
      return values.some((val) => normalizeCompare(val, caseInsensitive) === target);
    }
    case "neq": {
      const { values, caseInsensitive } = scalarValuesForAttribute(rule.attribute, member);
      const target = normalizeCompare(rule.value, caseInsensitive);
      return !values.some((val) => normalizeCompare(val, caseInsensitive) === target);
    }
    case "in": {
      const { values, caseInsensitive } = scalarValuesForAttribute(rule.attribute, member);
      const targets = new Set(rule.values.map((v) => normalizeCompare(v, caseInsensitive)));
      return values.some((val) => targets.has(normalizeCompare(val, caseInsensitive)));
    }
    case "contains": {
      const { values } = scalarValuesForAttribute(rule.attribute, member);
      const needle = String(rule.value).toLowerCase();
      return values.some((val) => typeof val === "string" && val.toLowerCase().includes(needle));
    }
    case "startsWith": {
      const { values } = scalarValuesForAttribute(rule.attribute, member);
      const prefix = String(rule.value).toLowerCase();
      return values.some((val) => typeof val === "string" && val.toLowerCase().startsWith(prefix));
    }
  }
}

// Runtime JSON Schemas & Capability Definitions

const scalarSchema: JsonSchema = {
  type: ["string", "number", "boolean"],
  description: "Scalar comparison value (string, number, or boolean).",
};

export const dynamicGroupRuleSchema: JsonSchema = {
  type: "object",
  required: ["op"],
  additionalProperties: false,
  description: "Typed dynamic group rule AST node using combinators (and, or, not) or predicates (eq, neq, in, contains, startsWith, exists) over non-self-editable attributes.",
  properties: {
    op: { enum: [...dynamicGroupCombinatorOperators, ...dynamicGroupLeafOperators], description: "Rule operator." },
    rules: { type: "array", items: { type: "object", additionalProperties: true }, description: "Child rules for and/or combinators." },
    rule: { type: "object", additionalProperties: true, description: "Child rule for not combinator." },
    attribute: { type: "string", description: "Non-self-editable attribute name (department, department_and_below, title, manager, costCenter, location, employeeType, memberOf, or custom.<key>)." },
    value: scalarSchema,
    values: { type: "array", items: scalarSchema, description: "Candidate values for the in operator." },
  },
};

export const dynamicGroupPreviewMemberSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["userId", "name"],
  properties: {
    userId: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    title: { type: "string" },
    departmentPath: { type: "string" },
  },
};

export const dynamicGroupDetailSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspace", "name", "kind", "createdAt", "memberCount", "rule", "expression", "updatedAt", "updatedBy"],
  properties: {
    id: { type: "string" },
    workspace: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    description: { type: "string" },
    kind: { const: "dynamic" },
    createdAt: { type: "number" },
    memberCount: { type: "integer", minimum: 0 },
    membershipLocked: { type: "boolean" },
    membershipLockSettings: { type: "array", items: { type: "string" } },
    rule: dynamicGroupRuleSchema,
    expression: { type: "string" },
    lastEvaluatedAt: { type: "number" },
    updatedAt: { type: "number" },
    updatedBy: { type: "string" },
    members: { type: "array", items: dynamicGroupPreviewMemberSchema },
  },
};

export const memberCustomAttributeSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["userId", "key", "value", "updatedAt", "updatedBy"],
  properties: {
    userId: { type: "string" },
    key: { type: "string" },
    value: scalarSchema,
    updatedAt: { type: "number" },
    updatedBy: { type: "string" },
  },
};

const adminBase = {
  version: 1,
  module: "organization",
  execution: "inline",
  openWorld: false,
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  administrative: true,
} as const;

export const dynamicGroupCapabilities = {
  create: {
    ...adminBase,
    id: "organization.group.dynamic.create",
    kind: "command",
    effect: "write",
    idempotent: false,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "organization.group" }],
    description: "Creates a dynamic organization group (kind dynamic) governed by a restricted membership rule AST or CEL-compatible expression over non-self-editable attributes (department, department_and_below, title, manager, costCenter, location, employeeType, memberOf, custom.<key>). Evaluates membership immediately and refuses manual add/remove operations.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        policyOnly: { type: "boolean" },
        name: { type: "string", minLength: 1, maxLength: 120, description: "Display name of the dynamic group." },
        email: { type: "string", maxLength: 200, description: "Optional email address for the dynamic group." },
        description: { type: "string", maxLength: 500, description: "Optional description of the dynamic group." },
        rule: dynamicGroupRuleSchema,
        expression: { type: "string", minLength: 1, maxLength: DYNAMIC_GROUP_MAX_EXPRESSION_LENGTH, description: "CEL-compatible membership rule expression (alternative to supplying rule AST)." },
      },
    },
    output: dynamicGroupDetailSchema,
  },
  get: {
    ...adminBase,
    id: "organization.group.dynamic.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "organization.group", target: "id" }],
    description: "Returns a dynamic group's rule AST, canonical CEL-compatible expression, last evaluation timestamp, member count, and current rule-computed members list. For administrators managing organization groups.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Dynamic group id." },
      },
    },
    output: dynamicGroupDetailSchema,
  },
  update: {
    ...adminBase,
    id: "organization.group.dynamic.update",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "organization.group", target: "id" }],
    description: "Updates a dynamic group's name, description, email, or membership rule (AST or CEL-compatible expression), validating non-self-editable attributes and cycle safety, then recomputes membership atomically and returns the updated dynamic group.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, description: "Dynamic group id to update." },
        name: { type: "string", minLength: 1, maxLength: 120, description: "Optional updated group name." },
        email: { type: ["string", "null"], maxLength: 200, description: "Optional updated email address, or null to clear." },
        description: { type: ["string", "null"], maxLength: 500, description: "Optional updated description, or null to clear." },
        rule: dynamicGroupRuleSchema,
        expression: { type: "string", minLength: 1, maxLength: DYNAMIC_GROUP_MAX_EXPRESSION_LENGTH, description: "Optional replacement CEL-compatible membership rule expression." },
      },
    },
    output: dynamicGroupDetailSchema,
  },
  preview: {
    ...adminBase,
    id: "organization.group.dynamic.preview",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "preview", resource: "organization.group" }],
    description: "Evaluates a candidate dynamic group rule (AST or CEL-compatible expression) live against active non-guest members in the caller's organization without saving anything, returning the canonical expression, exact match count, and matching people.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        rule: dynamicGroupRuleSchema,
        expression: { type: "string", minLength: 1, maxLength: DYNAMIC_GROUP_MAX_EXPRESSION_LENGTH, description: "Candidate CEL-compatible rule expression." },
        excludeGroupId: { type: "string", minLength: 1, description: "Optional group id being edited, used to detect memberOf cycles before saving." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["rule", "expression", "matchCount", "members"],
      properties: {
        rule: dynamicGroupRuleSchema,
        expression: { type: "string" },
        matchCount: { type: "integer", minimum: 0 },
        members: { type: "array", items: dynamicGroupPreviewMemberSchema },
      },
    },
  },
  recompute: {
    ...adminBase,
    id: "organization.group.dynamic.recompute",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "organization.group" }],
    description: "Recomputes membership for one dynamic group or all dynamic groups in the caller's organization in topological dependency order, returning member counts and added/removed deltas.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, description: "Optional dynamic group id; omit to recompute all dynamic groups in the organization." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["recomputed", "groups"],
      properties: {
        recomputed: { type: "integer", minimum: 0 },
        groups: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "memberCount", "added", "removed"],
            properties: {
              id: { type: "string" },
              memberCount: { type: "integer", minimum: 0 },
              added: { type: "integer", minimum: 0 },
              removed: { type: "integer", minimum: 0 },
            },
          },
        },
      },
    },
  },
  customAttributeSet: {
    ...adminBase,
    id: "organization.member.customattribute.set",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "organization.member", target: "userId", reaches: ["people"] }],
    description: "Sets or clears strictly administrator-managed custom attributes on an organization member (never self-editable by the member) and immediately recomputes affected dynamic groups.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["userId", "attributes"],
      properties: {
        userId: { type: "string", minLength: 1, description: "Organization member user id." },
        attributes: {
          type: "object",
          additionalProperties: { type: ["string", "number", "boolean", "null"] },
          description: "Map of attribute keys (matching ^[a-z][a-z0-9_]{1,47}$) to scalar values, or null to delete a key.",
        },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["userId", "attributes"],
      properties: {
        userId: { type: "string" },
        attributes: { type: "array", items: memberCustomAttributeSchema },
      },
    },
  },
  customAttributeList: {
    ...adminBase,
    id: "organization.member.customattribute.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "organization.member" }],
    description: "Lists strictly administrator-managed custom attributes for one organization member or across all members in the caller's organization.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        userId: { type: "string", minLength: 1, description: "Optional member user id filter." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["attributes"],
      properties: {
        attributes: { type: "array", items: memberCustomAttributeSchema },
      },
    },
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const dynamicGroupEvents = {
  changed: {
    type: "organization.group.dynamic.changed",
    version: 1,
    resource: "organization.group",
    description: "A dynamic organization group's rule was created, updated, or recomputed with updated membership.",
    data: {
      type: "object" as const,
      additionalProperties: false,
      required: ["groupId", "action", "memberCount"],
      properties: {
        groupId: { type: "string", description: "Dynamic group id." },
        action: { enum: ["created", "updated", "recomputed"], description: "Change applied to the dynamic group." },
        expression: { type: "string", description: "Canonical CEL-compatible rule expression." },
        memberCount: { type: "integer", minimum: 0, description: "Number of matched members after recomputation." },
        added: { type: "integer", minimum: 0, description: "Members added in this recomputation." },
        removed: { type: "integer", minimum: 0, description: "Members removed in this recomputation." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
