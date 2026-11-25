import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * A leaver handed over in one step (EN1; ENT-014). Drive hands a leaving member's files and their place as the last
 * manager of a shared drive to a successor (`drive.admin.owner.transfer`); what other modules keep in a person's name,
 * such as their flows, is handed over in the same step by the module that keeps it, through this registry, so that
 * the one capability an administrator runs, and its report, need nothing added when such a module arrives. Drive
 * provides the registry; a module with something to hand over registers when it starts.
 */

/** One thing handed over, or kept with the reason. */
export interface HandedItem {
  /** What it is, by the module's own word: `flow`, say. */
  kind: string;
  id: string;
  name: string;
  /** Why it stayed with the leaver, or what changed besides its owner, in English. */
  reason?: string;
}

export interface Handover {
  /** The module that keeps what it hands over. */
  module: string;
  /**
   * Hands everything of `from`'s in the context's organization to `to`, as one of its administrators asked. Running it
   * again hands over only what is still `from`'s. Answers what was handed over and what stayed, with why.
   */
  handOver(context: ExecutionContext, from: string, to: { id: string; name: string }): Promise<{ handed: HandedItem[]; kept: HandedItem[] }>;
}

export interface Handovers {
  register(handover: Handover): void;
  /** Every module's handing over, one after another; one that fails is reported as kept, with its reason. */
  run(context: ExecutionContext, from: string, to: { id: string; name: string }): Promise<{ handed: (HandedItem & { module: string })[]; kept: (HandedItem & { module: string })[] }>;
}

export function handovers(): Handovers {
  const registered: Handover[] = [];
  return {
    register(handover) {
      registered.push(handover);
    },
    async run(context, from, to) {
      const handed: (HandedItem & { module: string })[] = [];
      const kept: (HandedItem & { module: string })[] = [];
      for (const handover of registered) {
        try {
          const answer = await handover.handOver(context, from, to);
          handed.push(...answer.handed.map((item) => ({ ...item, module: handover.module })));
          kept.push(...answer.kept.map((item) => ({ ...item, module: handover.module })));
        } catch (error) {
          kept.push({ module: handover.module, kind: handover.module, id: "", name: handover.module, reason: `It could not be handed over: ${error instanceof Error ? error.message : String(error)}. Run the transfer again.` });
        }
      }
      return { handed, kept };
    },
  };
}

export const HANDOVERS = token<Handovers>("workspace.handovers", "what modules hand over when a member leaves");
