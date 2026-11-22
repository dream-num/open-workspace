import { UniverInstanceType } from "@univerjs/core";
import type { Availability, CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";

/*
 * What the document tools' definitions share: the kinds of file they work on, the parts of their schemas every tool
 * has, and how a capability of this module is made.
 */

/** The kinds of file the Univer editors make, as the page's apps name them (modules/office/client). */
export const kinds = {
  sheet: UniverInstanceType.UNIVER_SHEET, doc: UniverInstanceType.UNIVER_DOC, smartdoc: UniverInstanceType.UNIVER_DOC,
  slide: UniverInstanceType.UNIVER_SLIDE, base: UniverInstanceType.UNIVER_BASE, board: UniverInstanceType.UNIVER_BOARD,
} as const;
export type OfficeKind = keyof typeof kinds;

/** What a tool refuses because of what it was given: the caller's to fix, and said so. */
export class ToolInputError extends Error {
  /** What is at fault and what to do, for an agent (AGF-019): the field, the values it may take, the call to make first. */
  readonly advice?: { detail: { fields: string[]; allowed?: Record<string, unknown[]> }; hint?: string };
  constructor(message: string, advice?: ToolInputError["advice"]) {
    super(message);
    if (advice) this.advice = advice;
  }
}

export const present = (value: string | undefined) => value?.trim() ? value : undefined;
export const id = { type: "string", description: "The file's id, as drive.file.list gives it." };

const base = { version: 1, module: "office", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
export const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
export const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;

/** Whether the packages that run Univer without a page are installed. A server whose packages predate them still starts. */
function headlessAvailability(): Availability {
  try {
    import.meta.resolve("@univer-cli/headless-univer");
    return { state: "ready" };
  } catch {
    return { state: "not_configured", reason: "The packages for working on documents are not installed. Run `pnpm install` and start the server again." };
  }
}

/** A capability of this module. What the helpers refuse is the caller's to fix. */
export function capability<Input>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => Promise<unknown>): Capability {
  return {
    definition,
    availability: headlessAvailability,
    async run(input, context) {
      try {
        return await run(input as Input, context);
      } catch (error) {
        if (error instanceof ToolInputError) throw new WorkspaceError("invalid_input", error.message, error.advice ?? {});
        throw error;
      }
    },
  };
}
