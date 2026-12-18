import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { StoredRun } from "./repository.ts";

const conflict = "The group address or its policy changed since the previous review. Stop, explain the changes and wait for new confirmation.";

/** Keep the reviewed group ID, address hash and version in the existing private step record.
 * The written explanation may be excerpted and is never a source of version numbers.
 */
export function addressReview(history: Pick<StoredRun, "state" | "steps">[]) {
  // Only successful acts are recorded. A later failed act does not roll back earlier saves in a plan.
  const before = history.flatMap(turn => turn.state === "done" ? turn.steps.flatMap(s => s.addressReviews ?? []) : []);
  const current = new Map<string, { changed: boolean; version: string; address: string; outbound?: boolean }>();
  function record(step: StoredRun["steps"][number] | undefined, capability: string, output: unknown) {
    if (capability !== "mail.external.get" && capability !== "mail.external.set") return output;
    if (!step || !output || typeof output !== "object") return output;
    const { groupId, version, address, own } = output as {
      groupId?: string; version?: string; address?: string; own?: { outbound?: boolean };
    };
    if (!groupId || !address || !version) return output;
    const addressHash = createHash("sha256").update(address).digest("hex");
    // One approval step may cover several groups and include its own verification reads.
    const review = { groupId, addressHash, version };
    (step.addressReviews ??= []).push(review);
    // A successful write establishes the version for our own read-back. Its receipt omits
    // member permissions, so direct the assistant to the authorized read before reporting them.
    if (capability === "mail.external.set") {
      before.push(review);
      current.delete(groupId);
      return { saved: true, version, verify: { tool: "mail_external_get", input: { scope: "address", id: groupId } },
        next: "Read this address now. Report the verified effective policy, sources and member permissions." };
    }
    const prior = before.findLast(r => r.groupId === groupId || r.addressHash === addressHash);
    const changed = !!prior && (prior.version !== version || prior.groupId !== groupId || prior.addressHash !== addressHash);
    current.set(groupId, { changed, version, address, outbound: own?.outbound });
    if (changed) return { reviewConflict: conflict, previousVersion: prior.version, ...output };
    // The effective value can be identical for a local override and an inherited rule.
    // Make the replacement semantics explicit alongside the actual read, including on follow-ups.
    const preserveOutbound = own?.outbound === undefined
      ? "Inherited. Omit both outbound and inheritOutbound to keep inheritance. Copying the effective value would create a new local override."
      : "Local override. Include outbound: " + own.outbound + " to preserve it.";
    return { ...output, preserveOutbound };
  }
  function check(input: unknown) {
    const change = input as {
      scope?: string; id?: string; version?: string; expectedAddress?: string;
      options?: { active?: boolean }; outbound?: boolean; inheritOutbound?: boolean;
    };
    if (change?.scope !== "address" || !change.id) return;
    const read = current.get(change.id);
    if (!read) throw new WorkspaceError("invalid_input", "Read the email with mail_external_get, scope address. Use its groupId as id and copy its version.");
    if (read.changed) throw new WorkspaceError("conflict", conflict);
    if (read.version !== change.version) throw new WorkspaceError("conflict", "Use the exact version string from the current address review.");
    if (read.address !== change.expectedAddress || change.options?.active === undefined) {
      throw new WorkspaceError("invalid_input", "Include the reviewed email as expectedAddress and the intended options.active.");
    }
    if (change.outbound !== undefined && change.inheritOutbound) {
      throw new WorkspaceError("invalid_input", "Choose either an outbound override or inheritance.");
    }
    if (read.outbound !== undefined && change.outbound === undefined && !change.inheritOutbound) {
      throw new WorkspaceError("invalid_input", "Copy own.outbound to preserve it. Use inheritOutbound only when explicitly asked to remove that override.");
    }
  }
  return { record, check, hasPrevious: before.length > 0 };
}
