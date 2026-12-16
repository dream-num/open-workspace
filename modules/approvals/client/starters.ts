import type { ApprovalStarterTemplate } from "@open-workspace/core/approvals";
import { starterChain, starterChoice, starterSchema, starterSummary } from "@open-workspace/core/approval-starters";

/** A fresh designer draft is authored in the creator's language. These five starters only branch on numbers. */
export function localizeStarter(source: ApprovalStarterTemplate, locale: string) {
  const starter = structuredClone(source);
  const { slug } = starter;
  starter.formSchema = starterSchema(slug, starter.formSchema, locale);
  starter.chainSpec = starterChain(slug, starter.chainSpec, locale);
  for (const field of starter.formSchema.fields) {
    if (field.options) {
      field.options = field.options.map(option => typeof option === "string" ? starterChoice(slug, field, option, locale) : option);
    }
  }
  return { ...starter, ...starterSummary(source, locale) };
}
