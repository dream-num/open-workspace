/*
 * Deterministic multi-page section branching simulator (BP56 C.2, Part F #5).
 * Re-exported from the shared form engine in `@open-workspace/core/forms` so Forms and Approvals share one implementation.
 */
export {
  evaluateFormPath,
  nextSectionFrom,
  orderedSectionsOf,
  type BranchSimulationResult,
} from "@open-workspace/core/forms";
