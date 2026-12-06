import type {
  CurrencyAnswer,
  FormAnswers,
  FormDefinition,
  FormQuestion,
  FormResponseSummary,
  FormResponseView,
  GradeStatus,
  LineItemsAnswer,
  ManualQuestionGrade,
  QuestionGradeOutcome,
  QuestionSummaryStats,
} from "./types.ts";
import { isEmptyAnswer } from "./validation.ts";

/*
 * Quiz auto-grading, manual grading combiner, and summary analytics calculator (BP56 C.2, Part F #4).
 */

export interface GradeComputation {
  scoreEarned: number;
  scorePossible: number;
  gradeStatus: GradeStatus;
  hasManualPending: boolean;
  questionGrades: QuestionGradeOutcome[];
}

function normStr(val: string): string {
  return val.trim().toLowerCase();
}

function isAutoGradable(q: FormQuestion): boolean {
  if (!q.quiz || q.quiz.points <= 0) return false;
  if (q.quiz.manualGrading) return false;
  if (q.type === "paragraph" || q.type === "file_upload" || q.type === "line_items") return false;
  return q.quiz.correctAnswers !== undefined;
}

function answersMatch(q: FormQuestion, answer: unknown, expected: NonNullable<NonNullable<FormQuestion["quiz"]>["correctAnswers"]>): boolean {
  if (answer === undefined || answer === null) return false;
  switch (q.type) {
    case "short_answer":
    case "multiple_choice":
    case "dropdown":
    case "email":
    case "phone":
    case "date":
    case "time": {
      if (typeof answer !== "string") return false;
      const list = Array.isArray(expected) ? expected : [String(expected)];
      return list.some((e) => normStr(String(e)) === normStr(answer));
    }
    case "checkboxes": {
      if (!Array.isArray(answer) || !Array.isArray(expected)) return false;
      const aSet = new Set(answer.map((x) => normStr(String(x))));
      const eSet = new Set(expected.map((x) => normStr(String(x))));
      if (aSet.size !== eSet.size) return false;
      for (const item of eSet) if (!aSet.has(item)) return false;
      return true;
    }
    case "linear_scale":
    case "rating":
    case "number": {
      const aNum = typeof answer === "number" ? answer : Number(answer);
      if (!Number.isFinite(aNum)) return false;
      if (typeof expected === "number") return aNum === expected;
      if (Array.isArray(expected)) return expected.some((e) => Number(e) === aNum);
      return false;
    }
    case "currency": {
      const aAmt = typeof answer === "object" && answer !== null && "amount" in answer
        ? Number((answer as CurrencyAnswer).amount)
        : Number(answer);
      if (!Number.isFinite(aAmt)) return false;
      return typeof expected === "number" ? aAmt === expected : false;
    }
    case "multiple_choice_grid": {
      if (typeof answer !== "object" || Array.isArray(answer) || typeof expected !== "object" || Array.isArray(expected)) return false;
      const aObj = answer as Record<string, string>;
      const eObj = expected as Record<string, string>;
      const keys = Object.keys(eObj);
      if (!keys.length) return false;
      return keys.every((k) => typeof aObj[k] === "string" && normStr(aObj[k]) === normStr(eObj[k]));
    }
    case "checkbox_grid": {
      if (typeof answer !== "object" || Array.isArray(answer) || typeof expected !== "object" || Array.isArray(expected)) return false;
      const aObj = answer as Record<string, string[]>;
      const eObj = expected as Record<string, string[]>;
      const keys = Object.keys(eObj);
      if (!keys.length) return false;
      return keys.every((k) => {
        const aList = Array.isArray(aObj[k]) ? aObj[k] : [];
        const eList = Array.isArray(eObj[k]) ? eObj[k] : [];
        const aSet = new Set(aList.map(normStr));
        const eSet = new Set(eList.map(normStr));
        if (aSet.size !== eSet.size) return false;
        for (const item of eSet) if (!aSet.has(item)) return false;
        return true;
      });
    }
    default:
      return false;
  }
}

/** Grades a response against a quiz form's answer key + any manual editor grades. */
export function gradeQuizResponse(
  form: Pick<FormDefinition, "questions" | "quizConfig">,
  answers: FormAnswers,
  manualGrades: Record<string, ManualQuestionGrade> = {},
  reachableQuestionIds?: Set<string>,
): GradeComputation {
  if (!form.quizConfig.enabled) {
    return { scoreEarned: 0, scorePossible: 0, gradeStatus: "none", hasManualPending: false, questionGrades: [] };
  }

  let scoreEarned = 0;
  let scorePossible = 0;
  let hasManualPending = false;
  const questionGrades: QuestionGradeOutcome[] = [];

  for (const q of form.questions) {
    if (reachableQuestionIds && !reachableQuestionIds.has(q.id)) continue;
    const pts = q.quiz?.points ?? 0;
    if (pts <= 0) continue;
    scorePossible += pts;

    const manual = manualGrades[q.id];
    if (manual !== undefined) {
      const clamped = Math.max(0, Math.min(pts, manual.points));
      scoreEarned += clamped;
      questionGrades.push({
        questionId: q.id,
        pointsEarned: clamped,
        pointsPossible: pts,
        correct: clamped >= pts,
        manualPending: false,
        ...(manual.feedback ? { feedback: manual.feedback } : {}),
      });
      continue;
    }

    if (isAutoGradable(q) && q.quiz?.correctAnswers !== undefined) {
      const ok = answersMatch(q, answers[q.id], q.quiz.correctAnswers);
      const earned = ok ? pts : 0;
      scoreEarned += earned;
      questionGrades.push({
        questionId: q.id,
        pointsEarned: earned,
        pointsPossible: pts,
        correct: ok,
        manualPending: false,
        ...(ok && q.quiz.correctFeedback ? { feedback: q.quiz.correctFeedback } : {}),
        ...(!ok && q.quiz.incorrectFeedback ? { feedback: q.quiz.incorrectFeedback } : {}),
        ...(form.quizConfig.showCorrectAnswers ? { correctAnswers: q.quiz.correctAnswers } : {}),
      });
    } else {
      hasManualPending = true;
      questionGrades.push({
        questionId: q.id,
        pointsEarned: 0,
        pointsPossible: pts,
        manualPending: true,
      });
    }
  }

  scoreEarned = Math.round(scoreEarned * 100) / 100;
  scorePossible = Math.round(scorePossible * 100) / 100;

  let gradeStatus: GradeStatus;
  if (hasManualPending) {
    gradeStatus = "pending_review";
  } else if (form.quizConfig.releaseMode === "immediately") {
    gradeStatus = "released";
  } else {
    gradeStatus = "auto_graded";
  }

  return { scoreEarned, scorePossible, gradeStatus, hasManualPending, questionGrades };
}

/** Strips unreleased quiz scores/answer keys, grader IDs, and internal IDs before returning a response to its respondent. */
export function sanitizeResponseForRespondent(
  form: Pick<FormDefinition, "quizConfig">,
  response: FormResponseView,
  options?: { isPublic?: boolean },
): FormResponseView {
  const stripInternal = (view: FormResponseView): FormResponseView => {
    const { manualGrades: _mg, ...rest } = view;
    if (options?.isPublic) {
      const { workspaceId: _w, baseRecordId: _b, ...pub } = rest;
      return pub;
    }
    return rest;
  };

  if (!form.quizConfig.enabled) return stripInternal(response);
  const showPoints = form.quizConfig.showPointValues;
  if (response.gradeStatus === "released") {
    const questionGrades = response.questionGrades?.map((qg) => ({
      questionId: qg.questionId,
      pointsEarned: qg.pointsEarned,
      pointsPossible: showPoints ? qg.pointsPossible : 0,
      ...(form.quizConfig.showMissedQuestions && qg.correct !== undefined ? { correct: qg.correct } : {}),
      ...(qg.feedback ? { feedback: qg.feedback } : {}),
      ...(form.quizConfig.showCorrectAnswers && qg.correctAnswers !== undefined ? { correctAnswers: qg.correctAnswers } : {}),
    }));
    const cleaned = stripInternal({
      ...response,
      ...(showPoints ? {} : { scorePossible: undefined }),
      questionGrades,
    });
    if (!showPoints) delete cleaned.scorePossible;
    return cleaned;
  }
  // Grade is NOT yet released: withhold scoreEarned, manualGrades, questionGrades, and hidden scorePossible!
  const cleaned = stripInternal({
    ...response,
    scoreEarned: null,
    ...(showPoints ? {} : { scorePossible: undefined }),
    questionGrades: undefined,
  });
  if (!showPoints) delete cleaned.scorePossible;
  return cleaned;
}

/** Computes chart-ready summary distributions & quiz statistics across all responses of a form. */
export function computeFormSummary(
  form: Pick<FormDefinition, "id" | "questions" | "quizConfig" | "publishing">,
  responses: readonly FormResponseView[],
): FormResponseSummary {
  const questionStats: QuestionSummaryStats[] = form.questions.map((q) => {
    let answeredCount = 0;
    const choiceCounts = new Map<string, number>();
    const nums: number[] = [];
    const gridDist: Record<string, Record<string, number>> = {};
    const texts: string[] = [];

    // Seed declared options so zero-count bars still appear cleanly in charts.
    if (q.options?.length && (q.type === "multiple_choice" || q.type === "dropdown" || q.type === "checkboxes")) {
      for (const opt of q.options) choiceCounts.set(opt.label, 0);
    }

    for (const resp of responses) {
      const val = resp.answers[q.id];
      if (isEmptyAnswer(val)) continue;
      answeredCount += 1;

      switch (q.type) {
        case "multiple_choice":
        case "dropdown":
        case "person":
        case "department": {
          const label = String(val);
          choiceCounts.set(label, (choiceCounts.get(label) ?? 0) + 1);
          break;
        }
        case "checkboxes": {
          const list = Array.isArray(val) ? val : [val];
          for (const item of list) {
            const label = String(item);
            choiceCounts.set(label, (choiceCounts.get(label) ?? 0) + 1);
          }
          break;
        }
        case "linear_scale":
        case "rating":
        case "number": {
          const n = Number(val);
          if (Number.isFinite(n)) {
            nums.push(n);
            if (q.type !== "number") {
              const label = String(n);
              choiceCounts.set(label, (choiceCounts.get(label) ?? 0) + 1);
            }
          }
          break;
        }
        case "currency": {
          const amt = (val as CurrencyAnswer).amount;
          if (Number.isFinite(amt)) nums.push(amt);
          break;
        }
        case "line_items": {
          const total = (val as LineItemsAnswer).total;
          if (Number.isFinite(total)) nums.push(total);
          break;
        }
        case "multiple_choice_grid": {
          const obj = val as Record<string, string>;
          for (const [r, c] of Object.entries(obj)) {
            gridDist[r] ??= {};
            gridDist[r][c] = (gridDist[r][c] ?? 0) + 1;
          }
          break;
        }
        case "checkbox_grid": {
          const obj = val as Record<string, string[]>;
          for (const [r, cols] of Object.entries(obj)) {
            gridDist[r] ??= {};
            for (const c of cols) gridDist[r][c] = (gridDist[r][c] ?? 0) + 1;
          }
          break;
        }
        default: {
          if (texts.length < 25) texts.push(typeof val === "string" ? val : JSON.stringify(val));
          break;
        }
      }
    }

    const stat: QuestionSummaryStats = {
      questionId: q.id,
      title: q.title,
      type: q.type,
      answeredCount,
    };

    if (choiceCounts.size > 0) {
      stat.distribution = [...choiceCounts.entries()].map(([label, count]) => ({
        label,
        count,
        percent: answeredCount > 0 ? Math.round((count / answeredCount) * 1000) / 10 : 0,
      }));
    }
    if (nums.length > 0) {
      const sum = Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
      stat.numeric = {
        min: Math.min(...nums),
        max: Math.max(...nums),
        average: Math.round((sum / nums.length) * 100) / 100,
        sum,
      };
    }
    if (Object.keys(gridDist).length > 0) stat.gridDistribution = gridDist;
    if (texts.length > 0) stat.recentText = texts;
    return stat;
  });

  let quizSummary: FormResponseSummary["quizSummary"];
  if (form.quizConfig.enabled) {
    const scores = responses
      .filter((r) => typeof r.scoreEarned === "number")
      .map((r) => r.scoreEarned as number)
      .sort((a, b) => a - b);
    const possibleScore = form.questions.reduce((acc, q) => acc + (q.quiz?.points ?? 0), 0);
    const avg = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100 : 0;
    const median = scores.length
      ? scores.length % 2 === 1
        ? scores[Math.floor(scores.length / 2)]
        : Math.round(((scores[scores.length / 2 - 1] + scores[scores.length / 2]) / 2) * 100) / 100
      : 0;
    quizSummary = {
      averageScore: avg,
      medianScore: median,
      minScore: scores.length ? scores[0] : 0,
      maxScore: scores.length ? scores[scores.length - 1] : 0,
      possibleScore,
      gradedCount: responses.filter((r) => r.gradeStatus === "graded" || r.gradeStatus === "auto_graded" || r.gradeStatus === "released").length,
      pendingReviewCount: responses.filter((r) => r.gradeStatus === "pending_review").length,
      releasedCount: responses.filter((r) => r.gradeStatus === "released").length,
    };
  }

  return {
    formId: form.id,
    totalResponses: responses.length,
    acceptingResponses: form.publishing.acceptingResponses,
    ...(quizSummary ? { quizSummary } : {}),
    questions: questionStats,
  };
}
