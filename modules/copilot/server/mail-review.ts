import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { StoredRun } from "./repository.ts";
import { groupMailPreview } from "./tool-discovery.ts";

const conflict = "The group address, policy or member permissions changed since the previous review. Stop, explain the changes and wait for new confirmation.";

/** Only discard a written proposal. Cancelling a pending approval or reverting a save is a different operation. */
export function cancelMailPreview(prompt: string, prior?: Pick<StoredRun, "prompt" | "state" | "steps">) {
  if (prior?.state !== "done" || !prior.steps.some(step => step.addressReviews?.length) ||
    prior.steps.some(step => step.effect !== "none") || !groupMailPreview(prior.prompt)) return false;
  const [request, ...rest] = prompt.trim().split(/[.,!;\u3002\uff0c\uff01\uff1b\n]+/u).map(text => text.trim()).filter(Boolean);
  if (!request) return false;
  const discard = /^(?:please )?(?:cancel|discard|withdraw|drop) (?:the |this |that )?(?:previous |last |proposed )?(?:plan|proposal|draft)$|^(?:\u8bf7)?(?:\u64a4\u9500|\u53d6\u6d88|\u653e\u5f03|\u4f5c\u5e9f)(?:(?:\u521a\u624d|\u8fd9\u4e2a|\u4e0a\u4e2a|\u4e4b\u524d)\u7684?)?(?:\u65b9\u6848|\u8ba1\u5212|\u63d0\u6848)$/iu;
  return discard.test(request) && rest.every(part => /^(?:(?:also )?(?:do not|don't) (?:apply|execute|send)\b|(?:\u4e5f)?(?:\u4e0d\u8981|\u522b|\u52ff)(?:\u6267\u884c|\u53d1|\u4fee\u6539))/iu.test(part));
}

/** Keep the reviewed group ID, address hash and version in the existing private step record.
 * The written explanation may be excerpted and is never a source of version numbers.
 */
export function addressReview(history: Pick<StoredRun, "state" | "steps">[]) {
  // Only successful acts are recorded. A later failed act does not roll back earlier saves in a plan.
  const before = history.flatMap(turn => turn.state === "done" ? turn.steps.flatMap(s => s.addressReviews ?? []) : []);
  const current = new Map<string, {
    changed: boolean; verified: boolean; version: string; address: string; outbound?: boolean; reviewHash?: string;
  }>();
  function record(step: StoredRun["steps"][number] | undefined, capability: string, output: unknown) {
    if (capability !== "mail.external.get" && capability !== "mail.external.set") return output;
    if (!step || !output || typeof output !== "object") return output;
    const { reviewHash, ...visible } = output as {
      groupId?: string; version?: string; address?: string; own?: { outbound?: boolean };
      reviewHash?: string; effective?: { outbound?: boolean }; review?: { complete: boolean }; options?: { active?: boolean };
    };
    const { groupId, version, address, own } = visible;
    if (!groupId || !address || !version) return output;
    const addressHash = createHash("sha256").update(address).digest("hex");
    // One approval step may cover several groups and include its own verification reads.
    const review = { groupId, addressHash, version, reviewHash };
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
    const last = current.get(groupId);
    const changed = Boolean(
      (prior && (prior.version !== version || prior.groupId !== groupId || prior.addressHash !== addressHash ||
        (prior.reviewHash && prior.reviewHash !== reviewHash))) ||
      (last && (last.changed || last.version !== version || last.address !== address || last.reviewHash !== reviewHash)),
    );
    const verified = !changed && !!reviewHash && prior?.reviewHash === reviewHash;
    current.set(groupId, { changed, verified, version, address, outbound: own?.outbound, reviewHash });
    if (changed) return { reviewConflict: conflict, previousVersion: prior?.version ?? last?.version, ...visible };
    if (last && reviewHash && visible.review?.complete) {
      return { groupId, version, address, unchanged: true, next: "The complete review above is still current. Use it without further lookups." };
    }
    // The effective value can be identical for a local override and an inherited rule.
    // Make the replacement semantics explicit alongside the actual read, including on follow-ups.
    const preserveOutbound = own?.outbound === undefined
      ? "Inherited. Omit both outbound and inheritOutbound to keep inheritance. Copying the effective value would create a new local override."
      : "Local override. Include outbound: " + own.outbound + " to preserve it.";
    return { ...visible, preserveOutbound,
      ...(verified && { writeTarget: { scope: "address", id: groupId, expectedAddress: address, version } }),
      ...(visible.effective?.outbound === false && {
        outboundRestriction: "External delivery is blocked. Limit sendAs roles as requested and report the restriction. Do not lift the block to make sendAs work.",
      }),
      ...(visible.options?.active === false && {
        activation: "Receiving mail and sending as this group both require active=true. Include activation in a delivery proposal even when preserving unrelated settings. Preview first means wait before saving. Keep paused only when staging or when explicitly requested.",
      }),
      ...(visible.review?.complete && { coverage: "All members checked. No more member or directory reads needed." }),
    };
  }
  function check<T>(input: T): T {
    const change = input as {
      scope?: string; id?: string; version?: string; expectedAddress?: string;
      options?: { active?: boolean }; outbound?: boolean; inheritOutbound?: boolean; overrideOutbound?: boolean; expectedReview?: string; stageOnly?: boolean;
    };
    if (change?.scope !== "address" || !change.id) return input;
    const read = current.get(change.id);
    if (!read) throw new WorkspaceError("invalid_input", "Read the email with mail_external_get, scope address. Use its groupId as id and copy its version.");
    if (read.changed || (change.expectedReview !== undefined && change.expectedReview !== read.reviewHash)) throw new WorkspaceError("conflict", conflict);
    if (read.address !== change.expectedAddress || change.options?.active === undefined) {
      throw new WorkspaceError("invalid_input", "Include the reviewed email as expectedAddress and the intended options.active.");
    }
    if (read.version !== change.version) {
      // Only a matching review in both turns establishes a copy error. Never repair or apply a mismatched write.
      if (read.verified) {
        throw new WorkspaceError("invalid_input", "Both reviews match. Copy version " + JSON.stringify(read.version) + " from writeTarget without incrementing it. Retry only if already confirmed.");
      }
      throw new WorkspaceError("conflict", "Use the exact version string from the current address review.");
    }
    if ((read.version === "0" && change.options.active === false) !== Boolean(change.stageOnly)) {
      throw new WorkspaceError("invalid_input", "A new paused address cannot receive mail or send as the group. Use stageOnly only for an explicitly staged setup. If activation was not reviewed, stop and ask before activating.");
    }
    if (change.outbound !== undefined && change.inheritOutbound) {
      throw new WorkspaceError("invalid_input", "Choose either an outbound override or inheritance.");
    }
    if (read.outbound !== undefined && change.outbound === undefined && !change.inheritOutbound) {
      throw new WorkspaceError("invalid_input", "Copy own.outbound to preserve it. Use inheritOutbound only when explicitly asked to remove that override.");
    }
    const overriding = change.outbound !== undefined && change.outbound !== read.outbound;
    if (overriding !== Boolean(change.overrideOutbound)) {
      const keep = read.outbound === undefined ? "Omit outbound to keep inheritance." : "Keep outbound: " + read.outbound + ".";
      throw new WorkspaceError("invalid_input", keep + " A sendAs role does not change outbound policy. Only use overrideOutbound for an explicitly requested policy change.");
    }
    // Bind exactly what was reviewed before asking for approval. Never ask the model to copy a digest.
    return read.reviewHash ? { ...input, expectedReview: read.reviewHash } : input;
  }
  function previousAddress(prompt: string) {
    // Never infer a target from conversation text or pick one of several addresses.
    if (prompt.split("@").length !== 2) return;
    const address = prompt.match(/[a-z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i)?.[0].toLowerCase();
    if (!address) return;
    const hash = createHash("sha256").update(address).digest("hex");
    if (before.some(item => item.addressHash === hash)) return address;
  }
  return { record, check, previousAddress, hasPrevious: before.length > 0 };
}
