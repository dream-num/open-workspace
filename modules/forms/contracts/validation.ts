/*
 * Server- and client-shared validation for BP56 Forms & BP55 Approvals.
 * Re-exported from the shared form engine in `@open-workspace/core/forms`.
 */
export {
  assertSafeRegex,
  baseFieldTypeForQuestion,
  formatAnswerForSheet,
  formatAnswerForTable,
  isEmptyAnswer,
  isSafeHttpUrl,
  neutralizeSpreadsheetFormula,
  validateAllReachableAnswers,
  validateFormStructure,
  validateQuestionAnswer,
  type ValidationIssue,
} from "@open-workspace/core/forms";
