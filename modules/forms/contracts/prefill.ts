import type { FormAnswers, FormAnswerValue, FormDefinition, FormQuestion } from "./types.ts";

/*
 * Prefilled links (BP56 C.2 & C.3):
 * - Allows prefilling ONLY explicitly chosen visible questions (`q.<questionId>=...`).
 * - NEVER accepts hidden fields, computed fields (`total`, `score`, `gradeStatus`),
 *   file uploads, or permission-affecting fields (`role`, `respondentUserId`, `audience`, `dedupHash`).
 */

const DISALLOWED_TYPES = new Set<FormQuestion["type"]>(["file_upload", "line_items"]);
const FORBIDDEN_KEYS = new Set([
  "respondentUserId",
  "dedupHash",
  "role",
  "permissions",
  "audience",
  "score",
  "scoreEarned",
  "scorePossible",
  "gradeStatus",
  "total",
  "baseFileId",
  "baseRecordId",
  "status",
]);

function allowedPrefillQuestions(form: Pick<FormDefinition, "questions" | "publishing">): Map<string, FormQuestion> {
  const allowlist = form.publishing.prefillableQuestionIds !== undefined
    ? new Set(form.publishing.prefillableQuestionIds)
    : undefined;
  const map = new Map<string, FormQuestion>();
  for (const q of form.questions) {
    if (DISALLOWED_TYPES.has(q.type)) continue;
    if (allowlist && !allowlist.has(q.id)) continue;
    map.set(q.id, q);
  }
  return map;
}

/** Builds a query string for prefilling chosen visible questions of a form. */
export function buildPrefillQuery(
  form: Pick<FormDefinition, "questions" | "publishing">,
  values: Record<string, string | number | string[]>,
): string {
  const allowed = allowedPrefillQuestions(form);
  const params = new URLSearchParams();
  for (const [qid, raw] of Object.entries(values)) {
    if (FORBIDDEN_KEYS.has(qid)) continue;
    if (!allowed.has(qid)) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const s = String(item).trim();
        if (s) params.append(`q.${qid}`, s);
      }
    } else {
      const s = String(raw).trim();
      if (s) params.set(`q.${qid}`, s);
    }
  }
  return params.toString();
}

/**
 * Parses URL query parameters into safe initial form answers.
 * Silently ignores any forbidden, hidden, computed, file_upload, or non-allowlisted parameters.
 */
export function parsePrefillQuery(
  form: Pick<FormDefinition, "questions" | "publishing">,
  queryString: string,
): { answers: FormAnswers; rejectedKeys: string[] } {
  const allowed = allowedPrefillQuestions(form);
  const params = new URLSearchParams(queryString.startsWith("?") ? queryString.slice(1) : queryString);
  const answers: FormAnswers = {};
  const rejectedKeys: string[] = [];
  const grouped = new Map<string, string[]>();

  for (const [rawKey, value] of params.entries()) {
    const qid = rawKey.startsWith("q.") ? rawKey.slice(2) : rawKey;
    if (FORBIDDEN_KEYS.has(qid) || FORBIDDEN_KEYS.has(rawKey) || !allowed.has(qid)) {
      if (!rejectedKeys.includes(rawKey)) rejectedKeys.push(rawKey);
      continue;
    }
    const list = grouped.get(qid) ?? [];
    list.push(value);
    grouped.set(qid, list);
  }

  for (const [qid, vals] of grouped.entries()) {
    const q = allowed.get(qid)!;
    let parsed: FormAnswerValue = null;
    if (q.type === "checkboxes") {
      parsed = vals.map((v) => v.trim()).filter(Boolean);
    } else if (q.type === "number" || q.type === "linear_scale" || q.type === "rating") {
      const num = Number(vals[0]);
      if (Number.isFinite(num)) parsed = num;
    } else if (q.type === "currency") {
      const num = Number(vals[0]);
      if (Number.isFinite(num)) parsed = { amount: num, currency: q.currencyCode ?? "USD" };
    } else {
      parsed = vals[0]?.trim() ?? "";
    }
    if (parsed !== null && parsed !== "") {
      answers[qid] = parsed;
    }
  }

  return { answers, rejectedKeys };
}
