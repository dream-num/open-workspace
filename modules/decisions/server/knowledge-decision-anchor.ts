import {
  resolvePinnedAnchor,
  type AnchorResolutionResult,
  type PinnedAnchor,
} from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { DECISION_CAPABILITIES, DECISION_EVENTS } from "@open-workspace/core/decisions";
import type { PassageAnchor, SourcePassage } from "@open-workspace/core/knowledge";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { DecisionRightsPort } from "@open-workspace/server-core/decisions";
import type { IndexedSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant } from "@open-workspace/server-core/knowledge-query";
import {
  materializeOptions,
  type DecisionsRepository,
  type StoredDecision,
} from "./repository.ts";

/*
 * Canonical `decision` PassageAnchor Producer & Live-Rights Anchor Resolver (BP89; Z.17 E.8, E.9):
 *   - Emits canonical `PassageAnchor` of `kind: "decision"` (`{ kind: "decision", decisionId, optionId?, version? }`)
 *     from Decisions' `PassageSource` for both the decision record and every immutable `OptionVersion`.
 *   - Enforces live caller read permissions fail-closed in `readableRevisions` and `resolve` before any
 *     existence check or option version lookup (decision 0081 / E.8).
 */

export const DECISION_ANCHOR_RESOURCE = "decisions.decision";

export type DecisionPassageAnchor = Extract<PassageAnchor, { kind: "decision" }>;

export interface DecisionPassageSourceOptions {
  repository: DecisionsRepository;
  authorization?: Authorization;
  decisionRights?: () => DecisionRightsPort | undefined;
  capabilities?: () => CapabilityRegistry | undefined;
  isOn?: (workspace: string) => Promise<boolean>;
}

export interface DecisionAnchorResolverOptions {
  repository: DecisionsRepository;
  authorization?: Authorization;
  decisionRights?: () => DecisionRightsPort | undefined;
}

export interface DecisionAnchorResolver {
  resolve(
    context: ExecutionContext,
    input: { decisionId: string; optionId?: string; version?: number; revision?: string },
  ): Promise<AnchorResolutionResult>;
}

function isDecisionReader(context: ExecutionContext, decision: StoredDecision): boolean {
  if (decision.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  if (context.role === "guest" || context.actor.kind === "service") return false;
  const uid = context.actor.id;
  return (
    decision.ownerId === uid
    || decision.deciderIds.includes(uid)
    || decision.consultedIds.includes(uid)
    || decision.informedIds.includes(uid)
  );
}

async function isDecisionReadableLive(
  context: ExecutionContext,
  decision: StoredDecision,
  deps: { authorization?: Authorization; decisionRights?: () => DecisionRightsPort | undefined },
): Promise<boolean> {
  if (decision.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  if (context.role === "guest" || context.actor.kind === "service") return false;

  let allowed = isDecisionReader(context, decision);
  if (!allowed && decision.typeId) {
    const rights = deps.decisionRights?.();
    if (rights) {
      try {
        const rawAmount = decision.fields?.amount;
        const amount = typeof rawAmount === "number" && Number.isFinite(rawAmount) && rawAmount >= 0 ? rawAmount : undefined;
        const currency = typeof decision.fields?.currency === "string" && decision.fields.currency.trim() ? decision.fields.currency.trim() : undefined;
        const resolved = await rights.whoDecides(context, {
          decisionTypeId: decision.typeId,
          departmentId: decision.departmentId,
          ...(amount !== undefined ? { amount } : {}),
          ...(currency ? { currency } : {}),
          sensitivityLabelId: decision.sensitivityLabelId ?? undefined,
          reversibility: decision.reversibility,
          fields: decision.fields ?? undefined,
          requesterUserId: context.actor.id,
        });
        const uid = context.actor.id;
        allowed =
          resolved.callerMayDecide
          || resolved.deciders.some((p) => p.userId === uid)
          || resolved.consulted.some((p) => p.userId === uid)
          || resolved.informed.some((p) => p.userId === uid)
          || resolved.drivers.some((p) => p.userId === uid);
      } catch {
        allowed = false;
      }
    }
  }
  if (!allowed) return false;

  if (deps.authorization) {
    try {
      await deps.authorization.check(
        context,
        { workspace: context.workspace, type: DECISION_ANCHOR_RESOURCE, id: decision.id },
        "read",
      );
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Builds Decisions' canonical `PassageSource` producing strictly schema-valid `kind: "decision"` anchors
 * for the decision itself and every immutable `OptionVersion` (E.8, E.9).
 */
export function createDecisionPassageSource(options: DecisionPassageSourceOptions): IndexedSource {
  const { repository } = options;

  return {
    module: "decisions",
    events: [
      DECISION_EVENTS.decisionOpened,
      DECISION_EVENTS.decisionChanged,
      DECISION_EVENTS.decisionDecided,
      DECISION_EVENTS.decisionReopened,
      DECISION_EVENTS.decisionWithdrawn,
      DECISION_EVENTS.evidenceAdded,
      DECISION_EVENTS.evidenceConfirmed,
      DECISION_EVENTS.evidenceWithdrawn,
      DECISION_EVENTS.evidenceCorrected,
    ],

    async affected(event) {
      if (!event.type.startsWith("decisions.")) return [];
      const data = event.data as { id?: string; decisionId?: string } | undefined;
      const id = event.subject ?? data?.decisionId ?? data?.id;
      return id ? [{ workspace: event.workspace, type: DECISION_ANCHOR_RESOURCE, id }] : [];
    },

    async existing(workspace, after, limit) {
      const pageSize = 500;
      const seen = new Map<string, StoredDecision>();
      let beforeUpdatedAt: number | undefined;
      let beforeId: string | undefined;

      while (true) {
        const page = await repository.listDecisions(workspace, {
          ...(beforeUpdatedAt !== undefined && beforeId !== undefined ? { beforeUpdatedAt, beforeId } : {}),
          limit: pageSize,
        });
        if (page.length === 0) break;
        let added = 0;
        for (const row of page) {
          if (!seen.has(row.id)) {
            seen.set(row.id, row);
            added += 1;
          }
        }
        if (page.length < pageSize || added === 0) break;
        const last = page[page.length - 1];
        beforeUpdatedAt = last.updatedAt;
        beforeId = last.id;
      }

      const ordered = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
      const start = after ? ordered.findIndex((r) => r.id > after) : 0;
      const slice = start < 0 ? [] : ordered.slice(start, start + limit + 1);
      return {
        resources: slice.slice(0, limit).map((r) => ({ workspace, type: DECISION_ANCHOR_RESOURCE, id: r.id })),
        ...(slice.length > limit ? { nextCursor: slice[limit - 1].id } : {}),
      };
    },

    async read(resource) {
      if (resource.type !== DECISION_ANCHOR_RESOURCE || resource.source) return undefined;
      const stored = await repository.getDecision(resource.workspace, resource.id);
      if (!stored) return undefined;

      const [opts, vers] = await Promise.all([
        repository.listOptions(resource.workspace, stored.id),
        repository.listOptionVersions(resource.workspace, stored.id),
      ]);
      const materializedOpts = materializeOptions(opts, vers);
      const chosenOpt = stored.chosenOptionId && stored.chosenOptionId !== "none"
        ? materializedOpts.find((o) => o.id === stored.chosenOptionId)
        : undefined;
      const chosenVersion = chosenOpt && stored.chosenOptionVersion !== null && stored.chosenOptionVersion >= 1
        ? stored.chosenOptionVersion
        : undefined;

      const decisionAnchor: DecisionPassageAnchor = {
        kind: "decision",
        decisionId: stored.id,
        ...(chosenOpt ? { optionId: chosenOpt.id } : {}),
        ...(chosenVersion !== undefined ? { version: chosenVersion } : {}),
      };

      const participants = [...new Set([
        stored.ownerId,
        ...stored.deciderIds,
        ...stored.consultedIds,
        ...stored.informedIds,
      ].filter(Boolean))];

      const summaryParts = [
        stored.question,
        chosenOpt ? `Chosen option: ${chosenOpt.title}${chosenVersion !== undefined ? ` (v${chosenVersion})` : ""}` : undefined,
        stored.rationale ? `Rationale: ${stored.rationale}` : undefined,
      ].filter((part): part is string => Boolean(part));

      const passages: SourcePassage[] = [
        {
          key: "decision",
          text: summaryParts.join("\n"),
          language: "und",
          people: participants,
          anchor: decisionAnchor,
        },
      ];

      for (const opt of materializedOpts) {
        for (const ver of opt.versions) {
          const optionAnchor: DecisionPassageAnchor = {
            kind: "decision",
            decisionId: stored.id,
            optionId: opt.id,
            version: ver.version,
          };
          passages.push({
            key: `option:${opt.id}:v${ver.version}`,
            text: `${stored.question} — ${opt.title} (v${ver.version}): ${ver.summary}${ver.cost ? ` [${ver.cost}]` : ""}`,
            language: "und",
            people: participants,
            anchor: optionAnchor,
          });
        }
      }

      return {
        resource,
        places: stored.projectId ? [{ workspace: resource.workspace, type: "drive.file", id: stored.projectId }] : [],
        passages,
        updatedAt: stored.updatedAt,
        revision: String(stored.version),
      };
    },

    async readableRevisions(context, resources, mode) {
      if (context.role === "guest" || context.actor.kind === "service") {
        return resources.map(() => undefined);
      }
      const out: (string | undefined)[] = [];
      const enabled = options.isOn ? await options.isOn(context.workspace) : true;
      const needsGrant = needsProductGrant(context);
      const registry = needsGrant ? options.capabilities?.() : undefined;
      for (const ref of resources) {
        if (!enabled || ref.type !== DECISION_ANCHOR_RESOURCE || ref.workspace !== context.workspace || ref.source) {
          out.push(undefined);
          continue;
        }
        const stored = await repository.getDecision(context.workspace, ref.id);
        if (!stored || !(await isDecisionReadableLive(context, stored, options))) {
          out.push(undefined);
          continue;
        }
        if (needsGrant) {
          const admitted = registry
            ? await registry.admitRead(DECISION_CAPABILITIES.decisionGet, { id: ref.id }, context, mode)
            : false;
          if (!admitted) {
            out.push(undefined);
            continue;
          }
        }
        out.push(String(stored.version));
      }
      return out;
    },
  };
}

/**
 * Deterministic four-step live-rights resolver for `kind: "decision"` anchors (E.8, E.9).
 * Re-checks caller decision read access FIRST before checking existence or option versions,
 * failing closed with `unavailable/unreadable` for both nonexistent and private decisions
 * so non-participants cannot probe private decision IDs.
 */
export function createDecisionAnchorResolver(options: DecisionAnchorResolverOptions): DecisionAnchorResolver {
  const { repository } = options;

  return {
    async resolve(context, input): Promise<AnchorResolutionResult> {
      const anchor: DecisionPassageAnchor = {
        kind: "decision",
        decisionId: input.decisionId,
        ...(input.optionId ? { optionId: input.optionId } : {}),
        ...(input.version !== undefined ? { version: input.version } : {}),
      };
      const pinned: PinnedAnchor = {
        resource: {
          workspace: context.workspace,
          type: DECISION_ANCHOR_RESOURCE,
          id: input.decisionId,
        },
        anchor,
        ...(input.revision ? { revision: input.revision } : {}),
      };

      const stored = await repository.getDecision(context.workspace, input.decisionId);
      const readable = Boolean(stored && (await isDecisionReadableLive(context, stored, options)));

      return resolvePinnedAnchor(pinned, {
        canRead() {
          // Return false for BOTH nonexistent and unreadable decisions so callers cannot
          // distinguish private existing decisions (`unreadable`) from nonexistent IDs (`deleted`).
          return readable;
        },
        isDeleted() {
          return !stored;
        },
        async inspect() {
          if (!stored || !readable) {
            return { exists: false, readable: false };
          }
          const currentRevision = String(stored.version);
          if (!anchor.optionId) {
            return {
              exists: true,
              readable: true,
              currentRevision,
              structuralMatch: true,
              textAtPinned: stored.question,
            };
          }

          const [opt, versions] = await Promise.all([
            repository.getOption(context.workspace, anchor.optionId),
            repository.listOptionVersions(context.workspace, stored.id),
          ]);
          if (!opt || opt.decisionId !== stored.id) {
            return {
              exists: true,
              readable: true,
              currentRevision,
              structuralMatch: false,
            };
          }
          const optVersions = versions.filter((v) => v.optionId === opt.id);
          if (anchor.version !== undefined) {
            const matchedVer = optVersions.find((v) => v.version === anchor.version);
            if (!matchedVer) {
              return {
                exists: true,
                readable: true,
                currentRevision,
                structuralMatch: false,
              };
            }
            return {
              exists: true,
              readable: true,
              currentRevision,
              structuralMatch: true,
              textAtPinned: `${opt.title} (v${matchedVer.version}): ${matchedVer.summary}`,
            };
          }

          return {
            exists: true,
            readable: true,
            currentRevision,
            structuralMatch: true,
            textAtPinned: `${opt.title} (v${opt.currentVersion})`,
          };
        },
      });
    },
  };
}
