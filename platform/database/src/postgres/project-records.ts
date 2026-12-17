import type { ProjectRecordsRepository } from "@open-workspace/projects-server/repository";
import {
  decisionActionFromRow,
  decisionActionValues,
  decisionFromRow,
  decisionMaterialFromRow,
  decisionMaterialValues,
  decisionOptionFromRow,
  decisionOptionValues,
  decisionOptionVersionFromRow,
  decisionOptionVersionValues,
  decisionProposalFromRow,
  decisionProposalValues,
  decisionSourceLinkFromRow,
  decisionSourceLinkValues,
  decisionValues,
  type DecisionActionRow,
  type DecisionMaterialRow,
  type DecisionOptionRow,
  type DecisionOptionVersionRow,
  type DecisionProposalRow,
  type DecisionRow,
  type DecisionSourceLinkRow,
} from "../schema/project-records.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function postgresProjectRecords(database: PostgresDatabase): ProjectRecordsRepository {
  return repositoryOf<ProjectRecordsRepository>(database, {
    putDecision: async (on, decision) => {
      await on.query(`INSERT INTO decisions (
          id, workspace_id, question, type_id, state, source_path, source_json, owner_id,
          decider_ids_json, consulted_ids_json, informed_ids_json, deadline_at,
          chosen_option_id, chosen_option_version, decided_by, decided_by_kind, decided_at,
          rationale, rationale_drafted_by_ai, conditions_json, scope, reversibility,
          department_id, project_id, sensitivity_label_id, expected_outcome,
          time_fields_json, context_completeness_json, reopened_count, recommendation_json,
          agent_decision_json, policies_applied_json, exceptions_json, assumptions_json,
          depends_on_ids_json, outcome_steps_json, fields_json, version,
          created_by, created_at, updated_at
        ) VALUES (${ph(41)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          question = excluded.question, type_id = excluded.type_id, state = excluded.state,
          source_path = excluded.source_path, source_json = excluded.source_json, owner_id = excluded.owner_id,
          decider_ids_json = excluded.decider_ids_json, consulted_ids_json = excluded.consulted_ids_json,
          informed_ids_json = excluded.informed_ids_json, deadline_at = excluded.deadline_at,
          chosen_option_id = excluded.chosen_option_id, chosen_option_version = excluded.chosen_option_version,
          decided_by = excluded.decided_by, decided_by_kind = excluded.decided_by_kind, decided_at = excluded.decided_at,
          rationale = excluded.rationale, rationale_drafted_by_ai = excluded.rationale_drafted_by_ai,
          conditions_json = excluded.conditions_json, scope = excluded.scope, reversibility = excluded.reversibility,
          department_id = excluded.department_id, project_id = excluded.project_id,
          sensitivity_label_id = excluded.sensitivity_label_id, expected_outcome = excluded.expected_outcome,
          time_fields_json = excluded.time_fields_json, context_completeness_json = excluded.context_completeness_json,
          reopened_count = excluded.reopened_count, recommendation_json = excluded.recommendation_json,
          agent_decision_json = excluded.agent_decision_json, policies_applied_json = excluded.policies_applied_json,
          exceptions_json = excluded.exceptions_json, assumptions_json = excluded.assumptions_json,
          depends_on_ids_json = excluded.depends_on_ids_json, outcome_steps_json = excluded.outcome_steps_json,
          fields_json = excluded.fields_json, version = excluded.version, updated_at = excluded.updated_at`, decisionValues(decision));
    },
    getDecision: async (on, workspaceId, id) => {
      const row = (await on.query<DecisionRow>("SELECT * FROM decisions WHERE workspace_id = $1 AND id = $2", [workspaceId, id])).rows[0];
      return row ? decisionFromRow(row) : undefined;
    },
    async listDecisionIdsForIndex(on, workspaceId, after, limit) {
      const { rows } = await on.query<{ id: string }>("SELECT id FROM decisions WHERE workspace_id=$1 AND id>$2 ORDER BY id LIMIT $3",
        [workspaceId, after, limit]);
      return rows.map(row => row.id);
    },
    listDecisions: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.ownerId !== undefined) { params.push(filter.ownerId); where.push(`owner_id = $${params.length}`); }
      if (filter.states?.length) {
        const placeholders = filter.states.map((s) => {
          params.push(s);
          return `$${params.length}`;
        });
        where.push(`state IN (${placeholders.join(", ")})`);
      }
      if (filter.typeId) { params.push(filter.typeId); where.push(`type_id = $${params.length}`); }
      if (filter.projectId) { params.push(filter.projectId); where.push(`project_id = $${params.length}`); }
      if (filter.departmentId) { params.push(filter.departmentId); where.push(`department_id = $${params.length}`); }
      if (filter.sourcePath) { params.push(filter.sourcePath); where.push(`source_path = $${params.length}`); }
      if (filter.deadlineBefore) { params.push(filter.deadlineBefore); where.push(`deadline_at IS NOT NULL AND deadline_at <= $${params.length}`); }
      if (filter.beforeUpdatedAt !== undefined && filter.beforeId !== undefined) {
        params.push(filter.beforeUpdatedAt, filter.beforeId);
        const tsIdx = params.length - 1;
        const idIdx = params.length;
        where.push(`(updated_at < $${tsIdx} OR (updated_at = $${tsIdx} AND id COLLATE "C" > $${idIdx}))`);
      }
      params.push(filter.limit ?? 200);
      return (await on.query<DecisionRow>(
        `SELECT * FROM decisions WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(decisionFromRow);
    },

    putOption: async (on, option) => {
      await on.query(`INSERT INTO decision_options (
          id, workspace_id, decision_id, title, current_version, created_at, updated_at
        ) VALUES (${ph(7)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          title = excluded.title, current_version = excluded.current_version, updated_at = excluded.updated_at`, decisionOptionValues(option));
    },
    getOption: async (on, workspaceId, optionId) => {
      const row = (await on.query<DecisionOptionRow>("SELECT * FROM decision_options WHERE workspace_id = $1 AND id = $2", [workspaceId, optionId])).rows[0];
      return row ? decisionOptionFromRow(row) : undefined;
    },
    listOptions: async (on, workspaceId, decisionId) =>
      (await on.query<DecisionOptionRow>(
        'SELECT * FROM decision_options WHERE workspace_id = $1 AND decision_id = ANY($2::text[]) ORDER BY created_at ASC, id COLLATE "C" ASC',
        [workspaceId, typeof decisionId === "string" ? [decisionId] : decisionId],
      )).rows.map(decisionOptionFromRow),
    deleteOption: async (on, workspaceId, decisionId, optionId) => {
      const res = await on.query("DELETE FROM decision_options WHERE workspace_id = $1 AND decision_id = $2 AND id = $3", [workspaceId, decisionId, optionId]);
      return (res.rowCount ?? 0) > 0;
    },

    putOptionVersion: async (on, version) => {
      await on.query(`INSERT INTO decision_option_versions (
          id, workspace_id, decision_id, option_id, version, summary, risks_json, cost, needs_json,
          closes_at, proposed_by_evidence_id, created_at
        ) VALUES (${ph(12)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          summary = excluded.summary, risks_json = excluded.risks_json, cost = excluded.cost,
          needs_json = excluded.needs_json, closes_at = excluded.closes_at,
          proposed_by_evidence_id = excluded.proposed_by_evidence_id`, decisionOptionVersionValues(version));
    },
    listOptionVersions: async (on, workspaceId, decisionId) =>
      (await on.query<DecisionOptionVersionRow>(
        "SELECT * FROM decision_option_versions WHERE workspace_id = $1 AND decision_id = ANY($2::text[]) ORDER BY version ASC, created_at ASC",
        [workspaceId, typeof decisionId === "string" ? [decisionId] : decisionId],
      )).rows.map(decisionOptionVersionFromRow),

    putMaterial: async (on, material) => {
      await on.query(`INSERT INTO decision_materials (
          id, workspace_id, decision_id, kind, title, pinned_anchor_json, known_at,
          source_resource_type, source_resource_id, external_record_json, source_path,
          stale, drift_summary, added_by, added_at
        ) VALUES (${ph(15)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          kind = excluded.kind, title = excluded.title, pinned_anchor_json = excluded.pinned_anchor_json,
          known_at = excluded.known_at, source_resource_type = excluded.source_resource_type,
          source_resource_id = excluded.source_resource_id, external_record_json = excluded.external_record_json,
          source_path = excluded.source_path, stale = excluded.stale, drift_summary = excluded.drift_summary`, decisionMaterialValues(material));
    },
    getMaterial: async (on, workspaceId, decisionId, materialId) => {
      const row = (await on.query<DecisionMaterialRow>(
        "SELECT * FROM decision_materials WHERE workspace_id = $1 AND decision_id = $2 AND id = $3",
        [workspaceId, decisionId, materialId],
      )).rows[0];
      return row ? decisionMaterialFromRow(row) : undefined;
    },
    listMaterials: async (on, workspaceId, decisionId) =>
      (await on.query<DecisionMaterialRow>(
        'SELECT * FROM decision_materials WHERE workspace_id = $1 AND decision_id = ANY($2::text[]) ORDER BY added_at ASC, id COLLATE "C" ASC',
        [workspaceId, typeof decisionId === "string" ? [decisionId] : decisionId],
      )).rows.map(decisionMaterialFromRow),
    deleteMaterial: async (on, workspaceId, decisionId, materialId) => {
      const res = await on.query(
        "DELETE FROM decision_materials WHERE workspace_id = $1 AND decision_id = $2 AND id = $3",
        [workspaceId, decisionId, materialId],
      );
      return (res.rowCount ?? 0) > 0;
    },

    putAction: async (on, action) => {
      await on.query(`INSERT INTO decision_actions (
          id, workspace_id, decision_id, kind, title, resource_json, external_record_json,
          driver, driver_name, status, graded_outcome, failure_class, correlation_id,
          linked_by, linked_at, completed_at
        ) VALUES (${ph(16)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          title = excluded.title, resource_json = excluded.resource_json,
          external_record_json = excluded.external_record_json, driver = excluded.driver,
          driver_name = excluded.driver_name, status = excluded.status,
          graded_outcome = excluded.graded_outcome, failure_class = excluded.failure_class,
          correlation_id = excluded.correlation_id, completed_at = excluded.completed_at`, decisionActionValues(action));
    },
    listActions: async (on, workspaceId, decisionId) =>
      (await on.query<DecisionActionRow>(
        'SELECT * FROM decision_actions WHERE workspace_id = $1 AND decision_id = ANY($2::text[]) ORDER BY linked_at ASC, id COLLATE "C" ASC',
        [workspaceId, typeof decisionId === "string" ? [decisionId] : decisionId],
      )).rows.map(decisionActionFromRow),

    putSourceLink: async (on, link) => {
      await on.query(`INSERT INTO decision_source_links (
          id, workspace_id, decision_id, source_kind, source_module, source_type, source_id,
          external_source_key, metadata_json, created_at, updated_at
        ) VALUES (${ph(11)})
        ON CONFLICT (workspace_id, source_type, source_id) DO UPDATE SET
          decision_id = excluded.decision_id, source_kind = excluded.source_kind,
          source_module = excluded.source_module, external_source_key = excluded.external_source_key,
          metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`, decisionSourceLinkValues(link));
    },
    getSourceLinkByRef: async (on, workspaceId, sourceType, sourceId) => {
      const row = (await on.query<DecisionSourceLinkRow>(
        "SELECT * FROM decision_source_links WHERE workspace_id = $1 AND source_type = $2 AND source_id = $3",
        [workspaceId, sourceType, sourceId],
      )).rows[0];
      return row ? decisionSourceLinkFromRow(row) : undefined;
    },
    listSourceLinksForDecision: async (on, workspaceId, decisionId) =>
      (await on.query<DecisionSourceLinkRow>(
        'SELECT * FROM decision_source_links WHERE workspace_id = $1 AND decision_id = $2 ORDER BY created_at ASC, id COLLATE "C" ASC',
        [workspaceId, decisionId],
      )).rows.map(decisionSourceLinkFromRow),

    putProposal: async (on, proposal) => {
      await on.query(`INSERT INTO decision_proposals (
          id, workspace_id, status, source_kind, source_module, source_path, source_ref_json,
          external_source_key, question, type_id, owner_id, decider_ids_json, consulted_ids_json,
          informed_ids_json, participant_ids_json, options_json, materials_json, anchor_json,
          rationale, agent_id, on_behalf_of, confirm_as_decided, decision_id, decided_by,
          decided_at, created_by, created_at, updated_at
        ) VALUES (${ph(28)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          status = excluded.status, question = excluded.question, type_id = excluded.type_id,
          owner_id = excluded.owner_id, decider_ids_json = excluded.decider_ids_json,
          consulted_ids_json = excluded.consulted_ids_json, informed_ids_json = excluded.informed_ids_json,
          participant_ids_json = excluded.participant_ids_json, options_json = excluded.options_json,
          materials_json = excluded.materials_json, anchor_json = excluded.anchor_json,
          rationale = excluded.rationale, confirm_as_decided = excluded.confirm_as_decided,
          decision_id = excluded.decision_id, decided_by = excluded.decided_by,
          decided_at = excluded.decided_at, updated_at = excluded.updated_at`, decisionProposalValues(proposal));
    },
    claimProposal: async (on, workspaceId, id, nextStatus, decidedBy, decidedAt, rationale) => {
      const res = await on.query(
        "UPDATE decision_proposals SET status = $1, decided_by = $2, decided_at = $3, rationale = COALESCE($4, rationale), updated_at = $5 WHERE workspace_id = $6 AND id = $7 AND status = 'pending'",
        [nextStatus, decidedBy, decidedAt, rationale ?? null, decidedAt, workspaceId, id],
      );
      return (res.rowCount ?? 0) > 0;
    },
    getProposal: async (on, workspaceId, id) => {
      const row = (await on.query<DecisionProposalRow>("SELECT * FROM decision_proposals WHERE workspace_id = $1 AND id = $2", [workspaceId, id])).rows[0];
      return row ? decisionProposalFromRow(row) : undefined;
    },
    findProposalByExternalKey: async (on, workspaceId, externalSourceKey) => {
      const row = (await on.query<DecisionProposalRow>(
        "SELECT * FROM decision_proposals WHERE workspace_id = $1 AND external_source_key = $2 LIMIT 1",
        [workspaceId, externalSourceKey],
      )).rows[0];
      return row ? decisionProposalFromRow(row) : undefined;
    },
    listProposals: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.status) { params.push(filter.status); where.push(`status = $${params.length}`); }
      if (filter.sourceKind) { params.push(filter.sourceKind); where.push(`source_kind = $${params.length}`); }
      if (filter.beforeCreatedAt !== undefined && filter.beforeId !== undefined) {
        params.push(filter.beforeCreatedAt, filter.beforeId);
        const tsIdx = params.length - 1;
        const idIdx = params.length;
        where.push(`(created_at < $${tsIdx} OR (created_at = $${tsIdx} AND id COLLATE "C" > $${idIdx}))`);
      }
      params.push(filter.limit ?? 200);
      return (await on.query<DecisionProposalRow>(
        `SELECT * FROM decision_proposals WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(decisionProposalFromRow);
    },
  });
}
