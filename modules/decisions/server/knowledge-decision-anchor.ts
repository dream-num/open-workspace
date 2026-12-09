import {
  resolvePinnedAnchor,
  type AnchorResolutionResult,
  type PinnedAnchor,
} from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { DECISION_CAPABILITIES, DECISION_EVENTS } from "@open-workspace/core/decisions";
import type { PassageAnchor, SourcePassage } from "@open-workspace/core/knowledge";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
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
  capabilities?: () => CapabilityRegistry | undefined;
  isOn?: (workspace: string) => Promise<boolean>;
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
      const rows = await repository.listDecisions(workspace, { limit: 500 });
      const ordered = rows.sort((a, b) => a.id.localeCompare(b.id));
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
        if (!stored || !isDecisionReader(context, stored)) {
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
 * Re-checks caller decision read access FIRST before checking existence or option versions.
 */
export function createDecisionAnchorResolver(options: { repository: DecisionsRepository }): DecisionAnchorResolver {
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
      const readable = Boolean(stored && isDecisionReader(context, stored));

      return resolvePinnedAnchor(pinned, {
        canRead() {
          // If the decision doesn't exist at all, distinguish readable-vs-missing only after verifying caller role;
          // if the decision exists and the caller is NOT a participant, fail closed with `unreadable`!
          if (context.role === "guest" || context.actor.kind === "service") return false;
          if (stored && !readable) return false;
          return true;
        },
        isDeleted() {
          return !stored;
        },
        async inspect() {
          if (!stored) {
            return { exists: false, readable: true };
          }
          if (!readable) {
            return { exists: true, readable: false };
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
