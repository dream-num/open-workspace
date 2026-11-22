import type { ExecutionContext } from "@open-workspace/core/context";
import type { EffectiveSetting } from "@open-workspace/core/configuration";
import { productDefaults, type LocalizationContext } from "@open-workspace/core/localization";
import { deriveContext } from "@open-workspace/intl/context";
import { token } from "./module.ts";

export interface LocalizationSubject { workspace: string; user?: string }
export type LocalizationResolver = (subject: LocalizationSubject) => Promise<LocalizationContext>;
export interface LocalizationService {
  resolve: LocalizationResolver;
  defaultLanguage(organization?: string): Promise<EffectiveSetting>;
}
export const LOCALIZATION = token<LocalizationService>("workspace.localization", "the language, format region and time zone of one call");

export const productLocalization = Object.freeze(deriveContext(productDefaults).context);

export const subjectOf = ({ workspace, actor }: Pick<ExecutionContext, "workspace" | "actor">): LocalizationSubject =>
  actor.kind === "system" ? { workspace } : { workspace, user: actor.id };
