import type {
  CurrencyAnswer,
  FileUploadAnswerItem,
  FormAnswerValue,
  FormAnswers,
  FormDefinition,
  FormQuestion,
  FormQuestionType,
  LineItemsAnswer,
} from "./types.ts";

/*
 * Server- and client-shared validation for BP56 Forms:
 * - ReDoS-safe regular expression static checker (stack-based, rejecting nested quantifiers,
 *   backreferences, lookbehinds, and overly long patterns)
 * - Strict server-side validation for all 19 question types
 * - Server recomputation of `line_items` row amounts and `total` (never trusting client totals)
 * - Base smart table field-type mapping for 1:1 schema sync
 */

const MAX_REGEX_LENGTH = 200;
const MAX_TEXT_TEST_LENGTH = 1024;
const MAX_QUANTIFIER_BOUND = 100;
const MAX_VARIABLE_QUANTIFIERS_PER_BRANCH = 3;
const MAX_UNANCHORED_UNBOUNDED = 1;
const MAX_UNANCHORED_VARIABLE = 2;
const MAX_OVERLAPPING_UNBOUNDED_CHAIN = 2;
const MAX_ALTERNATION_OPERATORS = 8;
const MAX_ALTERNATING_GROUPS = 4;
const MAX_OTHER_OPTION_LENGTH = 200;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+?[\d\s().-]{6,24}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

export interface ValidationIssue {
  questionId?: string;
  field?: string;
  message: string;
}

type AtomMatcher = "any" | RegExp;

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapedLiteralChar(next: string): string | undefined {
  if (next === "n") return "\n";
  if (next === "r") return "\r";
  if (next === "t") return "\t";
  if (/^[\^$\\.*+?()[\]{}|/\-@#:,;=!~'`" ]$/.test(next)) return next;
  return undefined;
}

function broadEscapeMatcher(next: string, rawEscape: string): AtomMatcher {
  switch (next) {
    case "w": return /\w/u;
    case "W": return /\W/u;
    case "d": return /\d/u;
    case "D": return /\D/u;
    case "s": return /\s/u;
    case "S": return /\S/u;
    case "p":
    case "P":
      try { return new RegExp(rawEscape, "u"); } catch { return "any"; }
    default:
      return "any";
  }
}

/**
 * Stack-based static check rejecting ReDoS-prone regular expression constructs in user-supplied patterns:
 * nested quantifiers (`(a+)+`, `(a*)*`, `(\w?\w?)+`), quantified or nested alternations (`(a|aa)+`, `((a|aa))+`),
 * excessive alternations (`(a|aa)` repeated), numeric & named backreferences (`\1`–`\9`, `\k<...>`),
 * lookarounds (`(?=`, `(?!`, `(?<=`, `(?<!`), adjacent/sequential polynomial quantifiers across groups
 * (`\w+\w+`, `(\w+)(\w+)`, `a+b?a+`, `.*.*`, `\w{1,100}a\w{1,100}...`), unanchored multi-quantifier branches
 * (`\w+a\w+a\w+!$`, `^ok|\w+a\w+a\w+!$`), overlapping-delimiter unbounded chains (`^\w+a\w+a\w+!$`,
 * `^[a-z]+a[a-z]+a[a-z]+!$`), and overly long patterns.
 */
export function assertSafeRegex(pattern: string): RegExp {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error("Validation pattern must be a non-empty regular expression.");
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`Validation pattern exceeds ${MAX_REGEX_LENGTH} characters.`);
  }
  // Reject numeric & named backreferences and lookarounds which enable exponential/super-linear backtracking.
  if (/\\[1-9]|\\k</.test(pattern)) {
    throw new Error("Validation pattern cannot contain backreferences.");
  }
  if (/\(\?[<=!]/.test(pattern)) {
    throw new Error("Validation pattern cannot contain lookahead or lookbehind assertions.");
  }

  interface Frame {
    hasQuantifier: boolean;
    hasAlternation: boolean;
    hasUnbounded: boolean;
    pendingUnbounded: boolean;
    pendingWildcard: boolean;
    /** Cumulative variable-width quantifiers (`+`, `*`, `?`, `{m,}`, `{m,n}` with n>m) in the active branch. */
    branchVariableCount: number;
    /** Worst-case variable-width quantifier count across all alternation branches inside this frame. */
    maxBranchVariableCount: number;
    /** Cumulative unbounded quantifiers (`+`, `*`, `{m,}`) in the active branch. */
    branchUnboundedCount: number;
    /** Worst-case unbounded quantifier count across all alternation branches inside this frame. */
    maxBranchUnboundedCount: number;
    /** Chain length of unbounded quantifiers not separated by a disjoint literal delimiter. */
    overlappingUnboundedChain: number;
    /** Worst-case overlapping unbounded chain length across alternation branches inside this frame. */
    maxOverlappingUnboundedChain: number;
    /** Character matcher of the immediately preceding unbounded atom for delimiter disjointness checks. */
    prevUnboundedClass: AtomMatcher | null;
  }
  const makeFrame = (): Frame => ({
    hasQuantifier: false,
    hasAlternation: false,
    hasUnbounded: false,
    pendingUnbounded: false,
    pendingWildcard: false,
    branchVariableCount: 0,
    maxBranchVariableCount: 0,
    branchUnboundedCount: 0,
    maxBranchUnboundedCount: 0,
    overlappingUnboundedChain: 0,
    maxOverlappingUnboundedChain: 0,
    prevUnboundedClass: null,
  });

  const stack: Frame[] = [makeFrame()];
  let inClass = false;
  let classNegated = false;
  let classStart = -1;
  let lastAtomKind: "none" | "literal" | "broad" | "wildcard" | "group" = "none";
  let lastAtomMatcher: AtomMatcher = "any";
  let lastWasQuantifier = false;
  let totalAlternationOperators = 0;
  let totalAlternatingGroups = 0;
  // Top-level branch start anchoring (`^` before any atom in the current top-level `|` branch).
  let rootBranchAnchored = false;
  let rootBranchHasAtom = false;

  const isQuantifierStart = (idx: number): boolean => {
    const ch = pattern[idx];
    return ch === "+" || ch === "*" || ch === "?" || ch === "{";
  };

  const enforceBranchCaps = (frame: Frame, isRoot: boolean) => {
    if (frame.branchVariableCount > MAX_VARIABLE_QUANTIFIERS_PER_BRANCH) {
      throw new Error(`Validation pattern exceeds ${MAX_VARIABLE_QUANTIFIERS_PER_BRANCH} variable-width quantifiers in one branch (ReDoS risk).`);
    }
    if (frame.overlappingUnboundedChain > MAX_OVERLAPPING_UNBOUNDED_CHAIN) {
      throw new Error("Validation pattern contains an overlapping chain of unbounded quantifiers without disjoint delimiters (ReDoS risk).");
    }
    if (isRoot && !rootBranchAnchored) {
      if (frame.branchUnboundedCount > MAX_UNANCHORED_UNBOUNDED) {
        throw new Error(`Unanchored validation pattern branch cannot contain more than ${MAX_UNANCHORED_UNBOUNDED} unbounded quantifier (ReDoS risk).`);
      }
      if (frame.branchVariableCount > MAX_UNANCHORED_VARIABLE) {
        throw new Error(`Unanchored validation pattern branch cannot contain more than ${MAX_UNANCHORED_VARIABLE} variable-width quantifiers (ReDoS risk).`);
      }
    }
  };

  const applyQuantifier = (
    frame: Frame,
    kind: "unbounded" | "variable" | "fixed",
    atomKind: "none" | "literal" | "broad" | "wildcard" | "group",
    atomMatcher: AtomMatcher,
  ) => {
    frame.hasQuantifier = true;
    if (kind === "unbounded") {
      if (frame.pendingUnbounded) {
        throw new Error("Validation pattern contains adjacent or overlapping unbounded quantifiers (ReDoS risk).");
      }
      frame.hasUnbounded = true;
      frame.pendingUnbounded = true;
      if (atomKind === "wildcard") frame.pendingWildcard = true;
      frame.branchVariableCount += 1;
      frame.branchUnboundedCount += 1;
      frame.overlappingUnboundedChain += 1;
      frame.prevUnboundedClass = atomMatcher;
    } else if (kind === "variable") {
      frame.branchVariableCount += 1;
    }
    enforceBranchCaps(frame, stack.length === 1);
  };

  const onDisjointLiteralCheck = (frame: Frame, literalChar: string | undefined) => {
    if (
      literalChar !== undefined
      && frame.prevUnboundedClass !== null
      && frame.prevUnboundedClass !== "any"
      && !frame.prevUnboundedClass.test(literalChar)
    ) {
      frame.overlappingUnboundedChain = 0;
      frame.prevUnboundedClass = null;
    }
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const frame = stack[stack.length - 1];

    if (inClass) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "]") {
        inClass = false;
        const rawClass = pattern.slice(classStart, i + 1);
        lastAtomKind = classNegated ? "wildcard" : "broad";
        if (classNegated) {
          lastAtomMatcher = "any";
        } else {
          try {
            lastAtomMatcher = new RegExp(rawClass, "u");
          } catch {
            lastAtomMatcher = "any";
          }
        }
        lastWasQuantifier = false;
      }
      continue;
    }

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) throw new Error("Validation pattern has a trailing backslash.");
      if (stack.length === 1) rootBranchHasAtom = true;
      const escStart = i;
      i += 1;
      const isBroadEscape = next === "w" || next === "W" || next === "d" || next === "D" || next === "s" || next === "S" || next === "p" || next === "P";
      if ((next === "p" || next === "P") && pattern[i + 1] === "{") {
        const endBrace = pattern.indexOf("}", i + 2);
        if (endBrace < 0) throw new Error("Validation pattern has an unclosed unicode property escape.");
        i = endBrace;
      }
      const rawEscape = pattern.slice(escStart, i + 1);
      const nextQuant = isQuantifierStart(i + 1);
      const litChar = isBroadEscape ? undefined : escapedLiteralChar(next);
      if (!isBroadEscape && !nextQuant) {
        if (!frame.pendingWildcard) frame.pendingUnbounded = false;
        onDisjointLiteralCheck(frame, litChar);
      }
      lastAtomKind = isBroadEscape ? "broad" : "literal";
      lastAtomMatcher = isBroadEscape
        ? broadEscapeMatcher(next, rawEscape)
        : litChar !== undefined
          ? new RegExp(escapeRegexChar(litChar), "u")
          : "any";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "[") {
      if (stack.length === 1) rootBranchHasAtom = true;
      inClass = true;
      classStart = i;
      classNegated = pattern[i + 1] === "^";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "(") {
      if (stack.length === 1) rootBranchHasAtom = true;
      stack.push(makeFrame());
      // Skip non-capturing `(?:` or named capture `(?<name>` header cleanly so `?` is not treated as a quantifier.
      if (pattern[i + 1] === "?") {
        if (pattern[i + 2] === ":") {
          i += 2;
        } else if (pattern[i + 2] === "<") {
          const endName = pattern.indexOf(">", i + 3);
          if (endName < 0) throw new Error("Validation pattern has an unclosed named group.");
          i = endName;
        } else {
          throw new Error("Validation pattern contains unsupported group modifier.");
        }
      }
      lastAtomKind = "none";
      lastAtomMatcher = "any";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "|") {
      totalAlternationOperators += 1;
      if (totalAlternationOperators > MAX_ALTERNATION_OPERATORS) {
        throw new Error(`Validation pattern exceeds ${MAX_ALTERNATION_OPERATORS} alternation operators (ReDoS risk).`);
      }
      if (!frame.hasAlternation) {
        frame.hasAlternation = true;
        if (stack.length > 1) {
          totalAlternatingGroups += 1;
          if (totalAlternatingGroups > MAX_ALTERNATING_GROUPS) {
            throw new Error(`Validation pattern exceeds ${MAX_ALTERNATING_GROUPS} alternating groups (ReDoS risk).`);
          }
        }
      }
      frame.maxBranchVariableCount = Math.max(frame.maxBranchVariableCount, frame.branchVariableCount);
      frame.maxBranchUnboundedCount = Math.max(frame.maxBranchUnboundedCount, frame.branchUnboundedCount);
      frame.maxOverlappingUnboundedChain = Math.max(frame.maxOverlappingUnboundedChain, frame.overlappingUnboundedChain);
      frame.branchVariableCount = 0;
      frame.branchUnboundedCount = 0;
      frame.pendingUnbounded = false;
      frame.pendingWildcard = false;
      frame.overlappingUnboundedChain = 0;
      frame.prevUnboundedClass = null;
      if (stack.length === 1) {
        rootBranchAnchored = false;
        rootBranchHasAtom = false;
      }
      lastAtomKind = "none";
      lastAtomMatcher = "any";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) throw new Error("Validation pattern has unbalanced parentheses.");
      const closed = stack.pop()!;
      const parent = stack[stack.length - 1];
      const closedMaxVars = Math.max(closed.maxBranchVariableCount, closed.branchVariableCount);
      const closedMaxUnbounded = Math.max(closed.maxBranchUnboundedCount, closed.branchUnboundedCount);
      const closedMaxChain = Math.max(closed.maxOverlappingUnboundedChain, closed.overlappingUnboundedChain);
      const next = pattern[i + 1];
      const quantified = next === "+" || next === "*" || next === "?" || next === "{";
      if (quantified && (closed.hasQuantifier || closed.hasAlternation)) {
        throw new Error("Validation pattern contains nested or alternating quantifiers that are unsafe (ReDoS risk).");
      }
      if (parent.pendingUnbounded && closed.hasUnbounded) {
        throw new Error("Validation pattern contains adjacent or overlapping unbounded quantifiers across groups (ReDoS risk).");
      }
      // Propagate quantifier, alternation, unbounded flags AND sum variable/unbounded counts to parent.
      if (quantified || closed.hasQuantifier) parent.hasQuantifier = true;
      if (closed.hasAlternation) parent.hasAlternation = true;
      if (closed.hasUnbounded) parent.hasUnbounded = true;
      if (closed.pendingUnbounded) parent.pendingUnbounded = true;
      if (closed.pendingWildcard) parent.pendingWildcard = true;
      parent.branchVariableCount += closedMaxVars;
      parent.branchUnboundedCount += closedMaxUnbounded;
      if (closedMaxChain > 0) {
        parent.overlappingUnboundedChain += closedMaxChain;
        parent.prevUnboundedClass = closed.hasAlternation ? "any" : (closed.prevUnboundedClass ?? "any");
      }
      enforceBranchCaps(parent, stack.length === 1);
      lastAtomKind = closed.pendingWildcard ? "wildcard" : "group";
      lastAtomMatcher = "any";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "+" || ch === "*") {
      if (lastWasQuantifier || lastAtomKind === "none") {
        throw new Error("Validation pattern contains stacked or misplaced quantifiers.");
      }
      applyQuantifier(frame, "unbounded", lastAtomKind, lastAtomMatcher);
      lastWasQuantifier = true;
      continue;
    }

    if (ch === "?") {
      if (lastWasQuantifier) {
        // Lazy modifier (`+?`, `*?`, `??`, `{m,n}?`): reject double `??` chains (`a+??`).
        if (pattern[i - 1] === "?" && pattern[i - 2] !== undefined && isQuantifierStart(i - 2)) {
          throw new Error("Validation pattern contains stacked quantifiers.");
        }
        lastWasQuantifier = false;
        continue;
      }
      if (lastAtomKind === "none") {
        throw new Error("Validation pattern contains misplaced '?' quantifier.");
      }
      applyQuantifier(frame, "variable", lastAtomKind, lastAtomMatcher);
      lastWasQuantifier = true;
      continue;
    }

    if (ch === "{") {
      if (lastWasQuantifier || lastAtomKind === "none") {
        throw new Error("Validation pattern contains stacked or misplaced quantifiers.");
      }
      const close = pattern.indexOf("}", i + 1);
      if (close < 0) throw new Error("Validation pattern has an unclosed quantifier brace.");
      const spec = pattern.slice(i + 1, close);
      const m = /^(\d+)(?:,(\d*))?$/.exec(spec);
      if (!m) throw new Error("Validation pattern has an invalid quantifier range.");
      const min = Number(m[1]);
      const hasComma = spec.includes(",");
      const max = m[2] ? Number(m[2]) : undefined;
      if (min > MAX_QUANTIFIER_BOUND || (max !== undefined && (max > MAX_QUANTIFIER_BOUND || max < min))) {
        throw new Error(`Validation pattern quantifier bounds exceed ${MAX_QUANTIFIER_BOUND} or are invalid.`);
      }
      if (hasComma && max === undefined) {
        applyQuantifier(frame, "unbounded", lastAtomKind, lastAtomMatcher);
      } else if (hasComma && max !== min) {
        applyQuantifier(frame, "variable", lastAtomKind, lastAtomMatcher);
      } else {
        // Exact fixed `{n}` does NOT add variable-width backtracking.
        applyQuantifier(frame, "fixed", lastAtomKind, lastAtomMatcher);
      }
      i = close;
      lastWasQuantifier = true;
      continue;
    }

    if (ch === "^") {
      if (stack.length === 1 && !rootBranchHasAtom) {
        rootBranchAnchored = true;
      }
      lastAtomKind = "none";
      lastAtomMatcher = "any";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "$") {
      lastAtomKind = "none";
      lastAtomMatcher = "any";
      lastWasQuantifier = false;
      continue;
    }

    if (ch === ".") {
      if (stack.length === 1) rootBranchHasAtom = true;
      lastAtomKind = "wildcard";
      lastAtomMatcher = "any";
      lastWasQuantifier = false;
      continue;
    }

    if (stack.length === 1) rootBranchHasAtom = true;
    // Concrete single literal character clears pendingUnbounded (unless wildcard preceded),
    // resets overlappingUnboundedChain ONLY when strictly disjoint from prevUnboundedClass,
    // and NEVER resets the cumulative per-branch variable-width quantifier budget.
    const nextQuant = isQuantifierStart(i + 1);
    if (!nextQuant) {
      if (!frame.pendingWildcard) frame.pendingUnbounded = false;
      onDisjointLiteralCheck(frame, ch);
    }
    lastAtomKind = "literal";
    lastAtomMatcher = new RegExp(escapeRegexChar(ch), "u");
    lastWasQuantifier = false;
  }

  if (inClass || stack.length !== 1) {
    throw new Error("Validation pattern has unbalanced brackets or parentheses.");
  }
  enforceBranchCaps(stack[0], true);
  try {
    return new RegExp(pattern, "u");
  } catch (err) {
    throw new Error(`Invalid regular expression pattern: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Maps each of the 19 Form question types to its 1:1 Univer Bases smart table field type. */
export function baseFieldTypeForQuestion(type: FormQuestionType):
  | "text"
  | "number"
  | "currency"
  | "rating"
  | "date"
  | "singleSelect"
  | "multiSelect"
  | "email"
  | "phone" {
  switch (type) {
    case "multiple_choice":
    case "dropdown":
      return "singleSelect";
    case "checkboxes":
      return "multiSelect";
    case "linear_scale":
    case "number":
      return "number";
    case "rating":
      return "rating";
    case "date":
      return "date";
    case "currency":
      return "currency";
    case "email":
      return "email";
    case "phone":
      return "phone";
    default:
      return "text";
  }
}

/** Returns true only for valid http(s) URLs, rejecting javascript:, data:, vbscript:, etc. */
export function isSafeHttpUrl(raw: string | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Checks whether a form definition itself has valid sections, questions, URLs, regex patterns, and no duplicate IDs. */
export function validateFormStructure(
  form: Pick<FormDefinition, "sections" | "questions"> & { theme?: FormDefinition["theme"] },
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (form.theme?.headerImageUrl && !isSafeHttpUrl(form.theme.headerImageUrl)) {
    issues.push({ field: "theme.headerImageUrl", message: "Theme header image URL must use http:// or https://." });
  }
  if (!Array.isArray(form.sections) || form.sections.length === 0) {
    issues.push({ field: "sections", message: "A form must have at least one section." });
    return issues;
  }
  const sectionIds = new Set<string>();
  for (const section of form.sections) {
    if (!section.id?.trim()) {
      issues.push({ field: "sections", message: "Every section must have an id." });
      continue;
    }
    if (sectionIds.has(section.id)) {
      issues.push({ field: "sections", message: `Duplicate section id "${section.id}".` });
    }
    sectionIds.add(section.id);
    if (section.layoutBlocks) {
      for (const blk of section.layoutBlocks) {
        if (blk.url && !isSafeHttpUrl(blk.url)) {
          issues.push({ field: "sections", message: `Layout block "${blk.id}" URL must use http:// or https://.` });
        }
      }
    }
  }
  for (const section of form.sections) {
    if (section.nextAction?.kind === "goto" && !sectionIds.has(section.nextAction.sectionId)) {
      issues.push({ field: "sections", message: `Section "${section.title}" branches to unknown section "${section.nextAction.sectionId}".` });
    }
  }
  const questionIds = new Set<string>();
  for (const q of form.questions) {
    if (!q.id?.trim()) {
      issues.push({ field: "questions", message: "Every question must have an id." });
      continue;
    }
    if (questionIds.has(q.id)) {
      issues.push({ questionId: q.id, message: `Duplicate question id "${q.id}".` });
    }
    questionIds.add(q.id);
    if (!sectionIds.has(q.sectionId)) {
      issues.push({ questionId: q.id, message: `Question "${q.title}" references unknown section "${q.sectionId}".` });
    }
    if (q.validation?.pattern) {
      try {
        assertSafeRegex(q.validation.pattern);
      } catch (err) {
        issues.push({ questionId: q.id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    if (q.options) {
      for (const opt of q.options) {
        if (opt.branch?.kind === "goto" && !sectionIds.has(opt.branch.sectionId)) {
          issues.push({ questionId: q.id, message: `Option "${opt.label}" branches to unknown section "${opt.branch.sectionId}".` });
        }
      }
    }
  }
  return issues;
}

export function isEmptyAnswer(value: FormAnswerValue | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") {
    if ("rows" in value && Array.isArray((value as LineItemsAnswer).rows)) {
      return (value as LineItemsAnswer).rows.length === 0;
    }
    if ("amount" in value) {
      return !Number.isFinite((value as CurrencyAnswer).amount);
    }
    return Object.keys(value).length === 0;
  }
  return false;
}

function validateUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes ONE question's answer (recomputing `line_items` totals on the server).
 */
export function validateQuestionAnswer(
  question: FormQuestion,
  raw: FormAnswerValue | undefined,
): { value: FormAnswerValue; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const v = question.validation ?? {};

  if (isEmptyAnswer(raw)) {
    if (question.required) {
      issues.push({ questionId: question.id, message: `"${question.title}" is required.` });
    }
    return { value: null, issues };
  }

  switch (question.type) {
    case "short_answer":
    case "paragraph": {
      if (typeof raw !== "string") {
        issues.push({ questionId: question.id, message: `"${question.title}" must be text.` });
        return { value: null, issues };
      }
      const text = raw.trim();
      const maxDefault = question.type === "short_answer" ? 1000 : 20_000;
      const maxLen = v.maxLength ?? maxDefault;
      if (v.minLength !== undefined && text.length < v.minLength) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be at least ${v.minLength} characters.` });
      }
      if (text.length > maxLen) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be at most ${maxLen} characters.` });
      }
      if (v.format === "email" && !EMAIL_RE.test(text)) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a valid email address.` });
      }
      if (v.format === "url" && !validateUrl(text)) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a valid http(s) URL.` });
      }
      if (v.pattern) {
        const re = assertSafeRegex(v.pattern);
        if (text.length > MAX_TEXT_TEST_LENGTH || !re.test(text)) {
          issues.push({ questionId: question.id, message: v.patternMessage || `"${question.title}" does not match the required pattern.` });
        }
      }
      return { value: text, issues };
    }

    case "multiple_choice":
    case "dropdown": {
      if (typeof raw !== "string") {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a single selected option.` });
        return { value: null, issues };
      }
      const text = raw.trim();
      const allowed = (question.options ?? []).map((o) => o.label);
      const matched = (question.options ?? []).find((o) => o.label === text || o.id === text);
      if (!matched && !question.allowOther) {
        issues.push({ questionId: question.id, message: `"${question.title}" has invalid option "${text}". Allowed: ${allowed.join(", ")}.` });
      } else if (!matched && text.length > MAX_OTHER_OPTION_LENGTH) {
        issues.push({ questionId: question.id, message: `"${question.title}" custom "Other" answer must be at most ${MAX_OTHER_OPTION_LENGTH} characters.` });
      }
      return { value: matched ? matched.label : text, issues };
    }

    case "checkboxes": {
      const list = Array.isArray(raw) ? raw : [raw];
      if (!list.every((item) => typeof item === "string")) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a list of selected options.` });
        return { value: null, issues };
      }
      const normalized: string[] = [];
      for (const item of list as string[]) {
        const text = item.trim();
        if (!text) continue;
        const matched = (question.options ?? []).find((o) => o.label === text || o.id === text);
        if (!matched && !question.allowOther) {
          issues.push({ questionId: question.id, message: `"${question.title}" has invalid option "${text}".` });
          continue;
        }
        if (!matched && text.length > MAX_OTHER_OPTION_LENGTH) {
          issues.push({ questionId: question.id, message: `"${question.title}" custom "Other" answer must be at most ${MAX_OTHER_OPTION_LENGTH} characters.` });
          continue;
        }
        const label = matched ? matched.label : text;
        if (!normalized.includes(label)) normalized.push(label);
      }
      if (v.minSelected !== undefined && normalized.length < v.minSelected) {
        issues.push({ questionId: question.id, message: `"${question.title}" requires at least ${v.minSelected} selections.` });
      }
      if (v.maxSelected !== undefined && normalized.length > v.maxSelected) {
        issues.push({ questionId: question.id, message: `"${question.title}" allows at most ${v.maxSelected} selections.` });
      }
      return { value: normalized, issues };
    }

    case "linear_scale": {
      const num = typeof raw === "number" ? raw : Number(String(raw).trim());
      const min = question.scaleMin ?? v.min ?? 1;
      const max = question.scaleMax ?? v.max ?? 5;
      if (!Number.isInteger(num) || num < min || num > max) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a whole number between ${min} and ${max}.` });
      }
      return { value: num, issues };
    }

    case "rating": {
      const num = typeof raw === "number" ? raw : Number(String(raw).trim());
      const max = question.ratingMax ?? v.max ?? 5;
      if (!Number.isInteger(num) || num < 1 || num > max) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a rating from 1 to ${max}.` });
      }
      return { value: num, issues };
    }

    case "number": {
      const num = typeof raw === "number" ? raw : Number(String(raw).trim());
      if (!Number.isFinite(num)) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a valid number.` });
        return { value: null, issues };
      }
      if (v.integerOnly && !Number.isInteger(num)) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a whole number.` });
      }
      if (v.min !== undefined && num < v.min) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be at least ${v.min}.` });
      }
      if (v.max !== undefined && num > v.max) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be at most ${v.max}.` });
      }
      return { value: num, issues };
    }

    case "currency": {
      let amount: number;
      let currency = question.currencyCode ?? "USD";
      if (typeof raw === "number") {
        amount = raw;
      } else if (typeof raw === "object" && raw !== null && "amount" in raw) {
        amount = Number((raw as CurrencyAnswer).amount);
        if (typeof (raw as CurrencyAnswer).currency === "string" && (raw as CurrencyAnswer).currency.trim()) {
          currency = (raw as CurrencyAnswer).currency.trim().toUpperCase();
        }
      } else {
        amount = Number(String(raw).trim());
      }
      if (!Number.isFinite(amount)) {
        issues.push({ questionId: question.id, message: `"${question.title}" requires a valid monetary amount.` });
        return { value: null, issues };
      }
      if (!CURRENCY_CODE_RE.test(currency)) {
        issues.push({ questionId: question.id, message: `"${question.title}" requires a 3-letter ISO currency code.` });
      }
      if (question.currencyCode && currency !== question.currencyCode.toUpperCase()) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be in ${question.currencyCode.toUpperCase()}.` });
      }
      if (v.min !== undefined && amount < v.min) {
        issues.push({ questionId: question.id, message: `"${question.title}" amount must be at least ${v.min}.` });
      }
      if (v.max !== undefined && amount > v.max) {
        issues.push({ questionId: question.id, message: `"${question.title}" amount must be at most ${v.max}.` });
      }
      return { value: { amount: Math.round(amount * 100) / 100, currency }, issues };
    }

    case "email": {
      if (typeof raw !== "string" || !EMAIL_RE.test(raw.trim())) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a valid email address.` });
        return { value: null, issues };
      }
      return { value: raw.trim().toLowerCase(), issues };
    }

    case "phone": {
      if (typeof raw !== "string" || !PHONE_RE.test(raw.trim())) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a valid phone number.` });
        return { value: null, issues };
      }
      return { value: raw.trim(), issues };
    }

    case "date": {
      if (typeof raw !== "string" || !ISO_DATE_RE.test(raw.trim())) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be an ISO date (YYYY-MM-DD).` });
        return { value: null, issues };
      }
      return { value: raw.trim(), issues };
    }

    case "time": {
      if (typeof raw !== "string" || !TIME_RE.test(raw.trim())) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a 24-hour time (HH:MM).` });
        return { value: null, issues };
      }
      return { value: raw.trim(), issues };
    }

    case "multiple_choice_grid": {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        issues.push({ questionId: question.id, message: `"${question.title}" must map each row to one column choice.` });
        return { value: null, issues };
      }
      const rows = question.gridRows ?? [];
      const cols = question.gridColumns ?? [];
      const out: Record<string, string> = {};
      for (const [rowKey, colVal] of Object.entries(raw as Record<string, unknown>)) {
        const row = rows.find((r) => r.id === rowKey || r.label === rowKey);
        if (!row) {
          issues.push({ questionId: question.id, message: `"${question.title}" has unknown grid row "${rowKey}".` });
          continue;
        }
        if (typeof colVal !== "string") {
          issues.push({ questionId: question.id, message: `"${question.title}" row "${row.label}" expects one column value.` });
          continue;
        }
        const col = cols.find((c) => c.id === colVal || c.label === colVal);
        if (!col) {
          issues.push({ questionId: question.id, message: `"${question.title}" row "${row.label}" has unknown column "${colVal}".` });
          continue;
        }
        out[row.label] = col.label;
      }
      if ((v.requireOnePerRow || question.required) && rows.some((r) => !(r.label in out))) {
        issues.push({ questionId: question.id, message: `"${question.title}" requires one answer per row.` });
      }
      return { value: out, issues };
    }

    case "checkbox_grid": {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        issues.push({ questionId: question.id, message: `"${question.title}" must map each row to selected columns.` });
        return { value: null, issues };
      }
      const rows = question.gridRows ?? [];
      const cols = question.gridColumns ?? [];
      const out: Record<string, string[]> = {};
      for (const [rowKey, colVals] of Object.entries(raw as Record<string, unknown>)) {
        const row = rows.find((r) => r.id === rowKey || r.label === rowKey);
        if (!row) {
          issues.push({ questionId: question.id, message: `"${question.title}" has unknown grid row "${rowKey}".` });
          continue;
        }
        const arr = Array.isArray(colVals) ? colVals : [colVals];
        const chosen: string[] = [];
        for (const cv of arr) {
          if (typeof cv !== "string") continue;
          const col = cols.find((c) => c.id === cv || c.label === cv);
          if (!col) {
            issues.push({ questionId: question.id, message: `"${question.title}" row "${row.label}" has unknown column "${cv}".` });
            continue;
          }
          if (!chosen.includes(col.label)) chosen.push(col.label);
        }
        if (chosen.length) out[row.label] = chosen;
      }
      if ((v.requireOnePerRow || question.required) && rows.some((r) => !(r.label in out) || out[r.label].length === 0)) {
        issues.push({ questionId: question.id, message: `"${question.title}" requires at least one selection per row.` });
      }
      return { value: out, issues };
    }

    case "file_upload": {
      if (!Array.isArray(raw)) {
        issues.push({ questionId: question.id, message: `"${question.title}" must be a list of uploaded files.` });
        return { value: null, issues };
      }
      const files = raw as FileUploadAnswerItem[];
      const maxFiles = v.maxFiles ?? 5;
      if (files.length > maxFiles) {
        issues.push({ questionId: question.id, message: `"${question.title}" accepts at most ${maxFiles} files.` });
      }
      const allowedExt = (v.allowedExtensions ?? []).map((e) => e.toLowerCase().replace(/^\./, ""));
      const cleaned: FileUploadAnswerItem[] = [];
      for (const item of files) {
        if (!item || typeof item !== "object" || typeof item.driveFileId !== "string" || typeof item.fileName !== "string") {
          issues.push({ questionId: question.id, message: `"${question.title}" contains an invalid file reference.` });
          continue;
        }
        if (allowedExt.length) {
          const ext = item.fileName.split(".").pop()?.toLowerCase() ?? "";
          if (!allowedExt.includes(ext)) {
            issues.push({ questionId: question.id, message: `"${question.title}" does not allow .${ext} files.` });
            continue;
          }
        }
        if (v.maxFileSizeMb !== undefined && item.sizeBytes > v.maxFileSizeMb * 1024 * 1024) {
          issues.push({ questionId: question.id, message: `"${item.fileName}" exceeds ${v.maxFileSizeMb} MB.` });
          continue;
        }
        cleaned.push(item);
      }
      return { value: cleaned, issues };
    }

    case "person":
    case "department": {
      if (typeof raw !== "string" || !raw.trim()) {
        issues.push({ questionId: question.id, message: `"${question.title}" requires a valid ${question.type} id.` });
        return { value: null, issues };
      }
      return { value: raw.trim(), issues };
    }

    case "line_items": {
      const inputRows = Array.isArray(raw)
        ? raw
        : (typeof raw === "object" && raw !== null && Array.isArray((raw as LineItemsAnswer).rows))
          ? (raw as LineItemsAnswer).rows
          : null;
      if (!inputRows) {
        issues.push({ questionId: question.id, message: `"${question.title}" must provide a list of line item rows.` });
        return { value: null, issues };
      }
      const minRows = v.minRows ?? (question.required ? 1 : 0);
      const maxRows = v.maxRows ?? 100;
      if (inputRows.length < minRows) {
        issues.push({ questionId: question.id, message: `"${question.title}" requires at least ${minRows} line item(s).` });
      }
      if (inputRows.length > maxRows) {
        issues.push({ questionId: question.id, message: `"${question.title}" accepts at most ${maxRows} line items.` });
      }
      const cols = question.lineItemColumns?.length
        ? question.lineItemColumns
        : [
            { id: "description", label: "Description", type: "text" as const, required: true },
            { id: "quantity", label: "Quantity", type: "number" as const, required: true },
            { id: "unitPrice", label: "Unit price", type: "currency" as const, required: true },
            { id: "amount", label: "Amount", type: "currency" as const, required: false },
          ];
      const qtyCol = question.lineItemQuantityColumn ?? "quantity";
      const priceCol = question.lineItemUnitPriceColumn ?? "unitPrice";
      const amountCol = question.lineItemAmountColumn ?? "amount";

      const recomputedRows: Record<string, string | number>[] = [];
      let total = 0;

      for (let idx = 0; idx < inputRows.length; idx++) {
        const src = inputRows[idx];
        if (!src || typeof src !== "object" || Array.isArray(src)) {
          issues.push({ questionId: question.id, message: `Line item ${idx + 1} must be an object.` });
          continue;
        }
        const row: Record<string, string | number> = {};
        for (const col of cols) {
          // Always skip client-supplied computed amount if quantity + unitPrice columns exist.
          if (col.id === amountCol && cols.some((c) => c.id === qtyCol) && cols.some((c) => c.id === priceCol)) {
            continue;
          }
          const cell = (src as Record<string, unknown>)[col.id];
          if (cell === undefined || cell === null || cell === "") {
            if (col.required) {
              issues.push({ questionId: question.id, message: `Line item ${idx + 1}: "${col.label}" is required.` });
            }
            continue;
          }
          if (col.type === "number" || col.type === "currency") {
            const num = typeof cell === "number" ? cell : Number(String(cell).trim());
            if (!Number.isFinite(num) || num < 0) {
              issues.push({ questionId: question.id, message: `Line item ${idx + 1}: "${col.label}" must be a non-negative number.` });
              continue;
            }
            row[col.id] = Math.round(num * 100) / 100;
          } else {
            row[col.id] = String(cell).trim().slice(0, 500);
          }
        }
        // Server ALWAYS recomputes row amount and total — never trusts client-supplied `amount` or `total`.
        let rowAmount = 0;
        if (typeof row[qtyCol] === "number" && typeof row[priceCol] === "number") {
          rowAmount = Math.round((row[qtyCol] as number) * (row[priceCol] as number) * 100) / 100;
          row[amountCol] = rowAmount;
        } else if (typeof row[amountCol] === "number") {
          rowAmount = row[amountCol] as number;
        }
        total = Math.round((total + rowAmount) * 100) / 100;
        recomputedRows.push(row);
      }

      if (v.min !== undefined && total < v.min) {
        issues.push({ questionId: question.id, message: `"${question.title}" total must be at least ${v.min}.` });
      }
      if (v.max !== undefined && total > v.max) {
        issues.push({ questionId: question.id, message: `"${question.title}" total must be at most ${v.max}.` });
      }

      return {
        value: {
          rows: recomputedRows,
          total,
          ...(question.lineItemCurrency ? { currency: question.lineItemCurrency } : {}),
        },
        issues,
      };
    }
  }
}

/** Converts a validated form answer into a clean cell value for Univer Bases smart tables and linked sheets. */
export function formatAnswerForTable(question: FormQuestion, value: FormAnswerValue): unknown {
  if (value === null || value === undefined) return null;
  switch (question.type) {
    case "currency": {
      const c = value as CurrencyAnswer;
      return c.amount;
    }
    case "multiple_choice_grid": {
      const entries = Object.entries(value as Record<string, string>);
      return entries.map(([r, c]) => `${r}: ${c}`).join("; ");
    }
    case "checkbox_grid": {
      const entries = Object.entries(value as Record<string, string[]>);
      return entries.map(([r, cs]) => `${r}: ${cs.join(", ")}`).join("; ");
    }
    case "file_upload": {
      const files = value as FileUploadAnswerItem[];
      return files.map((f) => `${f.fileName} (${f.driveFileId})`).join(", ");
    }
    case "line_items": {
      const li = value as LineItemsAnswer;
      const cur = li.currency ? ` ${li.currency}` : "";
      return `${li.rows.length} items — Total: ${li.total}${cur}`;
    }
    default:
      return value;
  }
}

const FORMULA_PREFIX_RE = /^[ \t\r\n]*[=+\-@\t\r]/;

/** Neutralizes spreadsheet formula injection (OWASP CSV/Sheet injection; S3-M1) with a leading single quote. */
export function neutralizeSpreadsheetFormula(value: string): string {
  return FORMULA_PREFIX_RE.test(value) ? `'${value}` : value;
}

/** Converts a validated form answer into a spreadsheet cell primitive (string | number | boolean | null). */
export function formatAnswerForSheet(question: FormQuestion, value: FormAnswerValue): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  const formatted = formatAnswerForTable(question, value);
  if (formatted === null || formatted === undefined) return null;
  if (typeof formatted === "number" || typeof formatted === "boolean") {
    return formatted;
  }
  if (typeof formatted === "string") {
    return neutralizeSpreadsheetFormula(formatted);
  }
  if (Array.isArray(formatted)) return neutralizeSpreadsheetFormula(formatted.join(", "));
  return neutralizeSpreadsheetFormula(JSON.stringify(formatted));
}

/** Ensures submitted answers contain no unexpected keys and satisfy every reachable question's rules. */
export function validateAllReachableAnswers(
  form: Pick<FormDefinition, "questions">,
  reachableQuestionIds: Set<string>,
  rawAnswers: FormAnswers,
): { normalized: FormAnswers; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const normalized: FormAnswers = {};
  const questionById = new Map(form.questions.map((q) => [q.id, q]));

  // Refuse unknown keys, hidden/computed injections, or answers for skipped/unreachable sections!
  for (const [key, val] of Object.entries(rawAnswers)) {
    if (!questionById.has(key)) {
      issues.push({ field: key, message: `Unknown or disallowed field "${key}" cannot be submitted.` });
      continue;
    }
    if (!reachableQuestionIds.has(key) && !isEmptyAnswer(val)) {
      const q = questionById.get(key)!;
      issues.push({
        questionId: key,
        message: `Answer for "${q.title}" belongs to a skipped section and cannot be submitted on this branch path.`,
      });
    }
  }

  for (const question of form.questions) {
    if (!reachableQuestionIds.has(question.id)) continue;
    const { value, issues: qIssues } = validateQuestionAnswer(question, rawAnswers[question.id]);
    issues.push(...qIssues);
    if (!isEmptyAnswer(value)) {
      normalized[question.id] = value;
    }
  }

  return { normalized, issues };
}
