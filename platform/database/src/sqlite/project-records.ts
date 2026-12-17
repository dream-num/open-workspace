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
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const marks = (n: number) => Array(n).fill("?").join(", ");

export function sqliteProjectRecords(database: SqliteDatabase): ProjectRecordsRepository {
  const sql = (text: string) => database.prepare(text);

  const putDecision = sql(`INSERT INTO decisions (
      id, workspace_id, question, type_id, state, source_path, source_json, owner_id,
      decider_ids_json, consulted_ids_json, informed_ids_json, deadline_at,
      chosen_option_id, chosen_option_version, decided_by, decided_by_kind, decided_at,
      rationale, rationale_drafted_by_ai, conditions_json, scope, reversibility,
      department_id, project_id, sensitivity_label_id, expected_outcome,
      time_fields_json, context_completeness_json, reopened_count, recommendation_json,
      agent_decision_json, policies_applied_json, exceptions_json, assumptions_json,
      depends_on_ids_json, outcome_steps_json, fields_json, version,
      created_by, created_at, updated_at
    ) VALUES (${marks(41)})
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
      fields_json = excluded.fields_json, version = excluded.version, updated_at = excluded.updated_at`);

  const getDecision = sql("SELECT * FROM decisions WHERE workspace_id = ? AND id = ?");

  const putOption = sql(`INSERT INTO decision_options (
      id, workspace_id, decision_id, title, current_version, created_at, updated_at
    ) VALUES (${marks(7)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      title = excluded.title, current_version = excluded.current_version, updated_at = excluded.updated_at`);
  const getOption = sql("SELECT * FROM decision_options WHERE workspace_id = ? AND id = ?");
  const listOptions = sql("SELECT * FROM decision_options WHERE workspace_id = ? AND decision_id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, id ASC");
  const deleteOption = sql("DELETE FROM decision_options WHERE workspace_id = ? AND decision_id = ? AND id = ?");

  const putOptionVersion = sql(`INSERT INTO decision_option_versions (
      id, workspace_id, decision_id, option_id, version, summary, risks_json, cost, needs_json,
      closes_at, proposed_by_evidence_id, created_at
    ) VALUES (${marks(12)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      summary = excluded.summary, risks_json = excluded.risks_json, cost = excluded.cost,
      needs_json = excluded.needs_json, closes_at = excluded.closes_at,
      proposed_by_evidence_id = excluded.proposed_by_evidence_id`);
  const listOptionVersions = sql("SELECT * FROM decision_option_versions WHERE workspace_id = ? AND decision_id IN (SELECT value FROM json_each(?)) ORDER BY version ASC, created_at ASC");

  const putMaterial = sql(`INSERT INTO decision_materials (
      id, workspace_id, decision_id, kind, title, pinned_anchor_json, known_at,
      source_resource_type, source_resource_id, external_record_json, source_path,
      stale, drift_summary, added_by, added_at
    ) VALUES (${marks(15)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      kind = excluded.kind, title = excluded.title, pinned_anchor_json = excluded.pinned_anchor_json,
      known_at = excluded.known_at, source_resource_type = excluded.source_resource_type,
      source_resource_id = excluded.source_resource_id, external_record_json = excluded.external_record_json,
      source_path = excluded.source_path, stale = excluded.stale, drift_summary = excluded.drift_summary`);
  const getMaterial = sql("SELECT * FROM decision_materials WHERE workspace_id = ? AND decision_id = ? AND id = ?");
  const listMaterials = sql("SELECT * FROM decision_materials WHERE workspace_id = ? AND decision_id IN (SELECT value FROM json_each(?)) ORDER BY added_at ASC, id ASC");
  const deleteMaterial = sql("DELETE FROM decision_materials WHERE workspace_id = ? AND decision_id = ? AND id = ?");

  const putAction = sql(`INSERT INTO decision_actions (
      id, workspace_id, decision_id, kind, title, resource_json, external_record_json,
      driver, driver_name, status, graded_outcome, failure_class, correlation_id,
      linked_by, linked_at, completed_at
    ) VALUES (${marks(16)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      title = excluded.title, resource_json = excluded.resource_json,
      external_record_json = excluded.external_record_json, driver = excluded.driver,
      driver_name = excluded.driver_name, status = excluded.status,
      graded_outcome = excluded.graded_outcome, failure_class = excluded.failure_class,
      correlation_id = excluded.correlation_id, completed_at = excluded.completed_at`);
  const listActions = sql("SELECT * FROM decision_actions WHERE workspace_id = ? AND decision_id IN (SELECT value FROM json_each(?)) ORDER BY linked_at ASC, id ASC");

  const putSourceLink = sql(`INSERT INTO decision_source_links (
      id, workspace_id, decision_id, source_kind, source_module, source_type, source_id,
      external_source_key, metadata_json, created_at, updated_at
    ) VALUES (${marks(11)})
    ON CONFLICT (workspace_id, source_type, source_id) DO UPDATE SET
      decision_id = excluded.decision_id, source_kind = excluded.source_kind,
      source_module = excluded.source_module, external_source_key = excluded.external_source_key,
      metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`);
  const getSourceLinkByRef = sql("SELECT * FROM decision_source_links WHERE workspace_id = ? AND source_type = ? AND source_id = ?");
  const listSourceLinksForDecision = sql("SELECT * FROM decision_source_links WHERE workspace_id = ? AND decision_id = ? ORDER BY created_at ASC, id ASC");

  const putProposal = sql(`INSERT INTO decision_proposals (
      id, workspace_id, status, source_kind, source_module, source_path, source_ref_json,
      external_source_key, question, type_id, owner_id, decider_ids_json, consulted_ids_json,
      informed_ids_json, participant_ids_json, options_json, materials_json, anchor_json,
      rationale, agent_id, on_behalf_of, confirm_as_decided, decision_id, decided_by,
      decided_at, created_by, created_at, updated_at
    ) VALUES (${marks(28)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      status = excluded.status, question = excluded.question, type_id = excluded.type_id,
      owner_id = excluded.owner_id, decider_ids_json = excluded.decider_ids_json,
      consulted_ids_json = excluded.consulted_ids_json, informed_ids_json = excluded.informed_ids_json,
      participant_ids_json = excluded.participant_ids_json, options_json = excluded.options_json,
      materials_json = excluded.materials_json, anchor_json = excluded.anchor_json,
      rationale = excluded.rationale, confirm_as_decided = excluded.confirm_as_decided,
      decision_id = excluded.decision_id, decided_by = excluded.decided_by,
      decided_at = excluded.decided_at, updated_at = excluded.updated_at`);
  const getProposal = sql("SELECT * FROM decision_proposals WHERE workspace_id = ? AND id = ?");
  const claimProposal = sql(
    "UPDATE decision_proposals SET status = ?, decided_by = ?, decided_at = ?, rationale = COALESCE(?, rationale), updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'pending'",
  );
  const findProposalByExternalKey = sql("SELECT * FROM decision_proposals WHERE workspace_id = ? AND external_source_key = ? LIMIT 1");

  return repositoryOf<ProjectRecordsRepository>(database, {
    putDecision: (decision) => { putDecision.run(...decisionValues(decision)); },
    getDecision: (workspaceId, id) => {
      const row = getDecision.get(workspaceId, id) as DecisionRow | undefined;
      return row ? decisionFromRow(row) : undefined;
    },
    listDecisionIdsForIndex(workspaceId, after, limit) {
      const rows = sql("SELECT id FROM decisions WHERE workspace_id=? AND id>? ORDER BY id LIMIT ?").all(workspaceId, after, limit);
      return (rows as { id: string }[]).map(row => row.id);
    },
    listDecisions: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.ownerId !== undefined) { where.push("owner_id = ?"); params.push(filter.ownerId); }
      if (filter.states?.length) {
        where.push(`state IN (${marks(filter.states.length)})`);
        params.push(...filter.states);
      }
      if (filter.typeId) { where.push("type_id = ?"); params.push(filter.typeId); }
      if (filter.projectId) { where.push("project_id = ?"); params.push(filter.projectId); }
      if (filter.departmentId) { where.push("department_id = ?"); params.push(filter.departmentId); }
      if (filter.sourcePath) { where.push("source_path = ?"); params.push(filter.sourcePath); }
      if (filter.deadlineBefore) { where.push("deadline_at IS NOT NULL AND deadline_at <= ?"); params.push(filter.deadlineBefore); }
      if (filter.beforeUpdatedAt !== undefined && filter.beforeId !== undefined) {
        where.push("(updated_at < ? OR (updated_at = ? AND id > ?))");
        params.push(filter.beforeUpdatedAt, filter.beforeUpdatedAt, filter.beforeId);
      }
      params.push(filter.limit ?? 200);
      return (sql(`SELECT * FROM decisions WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id ASC LIMIT ?`).all(...params) as DecisionRow[]).map(decisionFromRow);
    },

    putOption: (option) => { putOption.run(...decisionOptionValues(option)); },
    getOption: (workspaceId, optionId) => {
      const row = getOption.get(workspaceId, optionId) as DecisionOptionRow | undefined;
      return row ? decisionOptionFromRow(row) : undefined;
    },
    listOptions: (workspaceId, decisionId) =>
      (listOptions.all(workspaceId, JSON.stringify(typeof decisionId === "string" ? [decisionId] : decisionId)) as DecisionOptionRow[]).map(decisionOptionFromRow),
    deleteOption: (workspaceId, decisionId, optionId) =>
      Number(deleteOption.run(workspaceId, decisionId, optionId).changes) > 0,

    putOptionVersion: (version) => { putOptionVersion.run(...decisionOptionVersionValues(version)); },
    listOptionVersions: (workspaceId, decisionId) =>
      (listOptionVersions.all(workspaceId, JSON.stringify(typeof decisionId === "string" ? [decisionId] : decisionId)) as DecisionOptionVersionRow[]).map(decisionOptionVersionFromRow),

    putMaterial: (material) => { putMaterial.run(...decisionMaterialValues(material)); },
    getMaterial: (workspaceId, decisionId, materialId) => {
      const row = getMaterial.get(workspaceId, decisionId, materialId) as DecisionMaterialRow | undefined;
      return row ? decisionMaterialFromRow(row) : undefined;
    },
    listMaterials: (workspaceId, decisionId) =>
      (listMaterials.all(workspaceId, JSON.stringify(typeof decisionId === "string" ? [decisionId] : decisionId)) as DecisionMaterialRow[]).map(decisionMaterialFromRow),
    deleteMaterial: (workspaceId, decisionId, materialId) =>
      Number(deleteMaterial.run(workspaceId, decisionId, materialId).changes) > 0,

    putAction: (action) => { putAction.run(...decisionActionValues(action)); },
    listActions: (workspaceId, decisionId) =>
      (listActions.all(workspaceId, JSON.stringify(typeof decisionId === "string" ? [decisionId] : decisionId)) as DecisionActionRow[]).map(decisionActionFromRow),

    putSourceLink: (link) => { putSourceLink.run(...decisionSourceLinkValues(link)); },
    getSourceLinkByRef: (workspaceId, sourceType, sourceId) => {
      const row = getSourceLinkByRef.get(workspaceId, sourceType, sourceId) as DecisionSourceLinkRow | undefined;
      return row ? decisionSourceLinkFromRow(row) : undefined;
    },
    listSourceLinksForDecision: (workspaceId, decisionId) =>
      (listSourceLinksForDecision.all(workspaceId, decisionId) as DecisionSourceLinkRow[]).map(decisionSourceLinkFromRow),

    putProposal: (proposal) => { putProposal.run(...decisionProposalValues(proposal)); },
    claimProposal: (workspaceId, id, nextStatus, decidedBy, decidedAt, rationale) =>
      Number(claimProposal.run(nextStatus, decidedBy, decidedAt, rationale ?? null, decidedAt, workspaceId, id).changes) > 0,
    getProposal: (workspaceId, id) => {
      const row = getProposal.get(workspaceId, id) as DecisionProposalRow | undefined;
      return row ? decisionProposalFromRow(row) : undefined;
    },
    findProposalByExternalKey: (workspaceId, externalSourceKey) => {
      const row = findProposalByExternalKey.get(workspaceId, externalSourceKey) as DecisionProposalRow | undefined;
      return row ? decisionProposalFromRow(row) : undefined;
    },
    listProposals: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.status) { where.push("status = ?"); params.push(filter.status); }
      if (filter.sourceKind) { where.push("source_kind = ?"); params.push(filter.sourceKind); }
      if (filter.beforeCreatedAt !== undefined && filter.beforeId !== undefined) {
        where.push("(created_at < ? OR (created_at = ? AND id > ?))");
        params.push(filter.beforeCreatedAt, filter.beforeCreatedAt, filter.beforeId);
      }
      params.push(filter.limit ?? 200);
      return (sql(`SELECT * FROM decision_proposals WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`).all(...params) as DecisionProposalRow[]).map(decisionProposalFromRow);
    },
  });
}
