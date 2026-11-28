import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { InvitationDestination } from "@open-workspace/core/organization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";

/** The owning app checks the actual reader. Selecting a destination never changes its sharing. */
export function invitationDestinations(registry: CapabilityRegistry | undefined, documents: () => Documents | undefined) {
  return async (context: ExecutionContext, destination: InvitationDestination): Promise<boolean> => {
    if (!registry) return false;
    if (destination.type === "drive.file") {
      const files = documents();
      if (!files) return false;
      const input = { id: destination.id };
      if ((await registry.check("drive.file.read", input, context)).refusal) return false;
      if ((await registry.check("office.doc.read", input, context)).refusal) return false;
      const caller = callerOf(context);
      const file = await files.find(caller, destination.id);
      return (file?.kind === "doc" || file?.kind === "smartdoc") && await files.allowed(caller, destination.id, "read");
    }
    try {
      const space = await registry.execute("chat.conversation.get", { conversation: destination.id }, context) as { kind: string };
      return space.kind === "space";
    } catch (error) {
      if (isWorkspaceError(error)) return false;
      throw error;
    }
  };
}
