import type { Migration } from "./migration.ts";

/*
 * BP68 — Supplementary Requirement U: Bitemporal Knowledge (U.1, U.5, U.7, U.8/N.6).
 *
 * Strictly additive, lossless, data-preserving migrations 685–687:
 *   - 685: Bitemporal valid-time (`valid_from`, `valid_to`) and record-time (`recorded_at`, `superseded_at`)
 *          intervals plus provenance/conflict columns on `knowledge_provenance`, and immutable append-only
 *          `knowledge_facts` table with full lossless backfill of all pre-existing facts.
 *   - 686: Document version & validity periods on `knowledge_passages`, retained historical passage archive
 *          `knowledge_passage_versions`, and conflict review queue `knowledge_conflicts`.
 *   - 687: `known_at` workspace-clock column on `pending_changes` decision records (Part N.6 / U.8).
 *
 * Every new table declares `workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE`.
 */

const migration685 = (engine: "sqlite" | "postgres") => {
  const big = engine === "sqlite" ? "INTEGER" : "BIGINT";
  const real = engine === "sqlite" ? "REAL" : "DOUBLE PRECISION";
  const confidenceExpr = engine === "sqlite"
    ? "CASE WHEN origin = 'model' AND evidence IS NOT NULL THEN CAST(json_extract(evidence, '$.confidence') AS REAL) ELSE NULL END"
    : "CASE WHEN origin = 'model' AND evidence IS NOT NULL THEN NULLIF(evidence::jsonb->>'confidence', '')::double precision ELSE NULL END";
  const principalExpr = engine === "sqlite"
    ? "COALESCE(json_extract(ef.entity, '$.principal'), json_extract(et.entity, '$.principal'))"
    : "COALESCE(ef.entity::jsonb->>'principal', et.entity::jsonb->>'principal')";

  return `
    ALTER TABLE knowledge_provenance ADD COLUMN valid_from ${big} NOT NULL DEFAULT 0;
    ALTER TABLE knowledge_provenance ADD COLUMN valid_to ${big};
    ALTER TABLE knowledge_provenance ADD COLUMN recorded_at ${big} NOT NULL DEFAULT 0;
    ALTER TABLE knowledge_provenance ADD COLUMN superseded_at ${big};
    ALTER TABLE knowledge_provenance ADD COLUMN fact_key TEXT NOT NULL DEFAULT '';
    ALTER TABLE knowledge_provenance ADD COLUMN source_time ${big};
    ALTER TABLE knowledge_provenance ADD COLUMN extracted INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE knowledge_provenance ADD COLUMN confidence ${real};
    ALTER TABLE knowledge_provenance ADD COLUMN conflict_group_id TEXT;
    ALTER TABLE knowledge_provenance ADD COLUMN in_conflict INTEGER NOT NULL DEFAULT 0;

    UPDATE knowledge_provenance
    SET
      valid_from = COALESCE(
        (SELECT m.passage_updated_at FROM knowledge_resources m
         WHERE m.workspace_id = knowledge_provenance.workspace_id AND m.resource_key = knowledge_provenance.resource_key),
        0
      ),
      recorded_at = COALESCE(
        (SELECT m.passage_updated_at FROM knowledge_resources m
         WHERE m.workspace_id = knowledge_provenance.workspace_id AND m.resource_key = knowledge_provenance.resource_key),
        0
      ),
      source_time = (SELECT m.passage_updated_at FROM knowledge_resources m
        WHERE m.workspace_id = knowledge_provenance.workspace_id AND m.resource_key = knowledge_provenance.resource_key),
      fact_key = relation_id,
      extracted = CASE WHEN origin = 'model' THEN 1 ELSE 0 END,
      confidence = ${confidenceExpr}
    WHERE fact_key = '';

    CREATE INDEX knowledge_provenance_valid_at ON knowledge_provenance (workspace_id, valid_from, valid_to);
    CREATE INDEX knowledge_provenance_known_at ON knowledge_provenance (workspace_id, recorded_at, superseded_at);
    CREATE INDEX knowledge_provenance_fact_key ON knowledge_provenance (workspace_id, fact_key, recorded_at);

    CREATE TABLE knowledge_facts (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      fact_key TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      subject_type TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object_id TEXT,
      object_type TEXT,
      value_text TEXT,
      value_json TEXT,
      relation_id TEXT,
      source_resource_key TEXT NOT NULL,
      source_module TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'module',
      evidence_json TEXT,
      source_time ${big},
      valid_from ${big} NOT NULL,
      valid_to ${big},
      recorded_at ${big} NOT NULL,
      superseded_at ${big},
      extracted INTEGER NOT NULL DEFAULT 0,
      confidence ${real},
      conflict_group_id TEXT,
      in_conflict INTEGER NOT NULL DEFAULT 0,
      principal_id TEXT,
      created_by TEXT,
      PRIMARY KEY (workspace_id, id)
    );
    CREATE INDEX knowledge_facts_valid_at ON knowledge_facts (workspace_id, valid_from, valid_to);
    CREATE INDEX knowledge_facts_known_at ON knowledge_facts (workspace_id, recorded_at, superseded_at);
    CREATE INDEX knowledge_facts_key_recorded ON knowledge_facts (workspace_id, fact_key, recorded_at);
    CREATE INDEX knowledge_facts_subject ON knowledge_facts (workspace_id, subject_id, predicate, recorded_at);
    CREATE INDEX knowledge_facts_source ON knowledge_facts (workspace_id, source_resource_key);
    CREATE INDEX knowledge_facts_principal ON knowledge_facts (workspace_id, principal_id);
    CREATE INDEX knowledge_facts_conflict ON knowledge_facts (workspace_id, conflict_group_id);

    INSERT INTO knowledge_facts (
      workspace_id, id, fact_key, subject_id, subject_type, predicate,
      object_id, object_type, value_text, value_json, relation_id,
      source_resource_key, source_module, origin, evidence_json, source_time,
      valid_from, valid_to, recorded_at, superseded_at, extracted, confidence,
      conflict_group_id, in_conflict, principal_id, created_by
    )
    SELECT
      p.workspace_id,
      'rel:' || p.relation_id || ':' || p.module || ':' || p.origin || ':' || p.resource_key,
      r.from_id || ':' || r.type || ':' || r.to_id,
      r.from_id,
      ef.type,
      r.type,
      r.to_id,
      et.type,
      NULL,
      NULL,
      r.id,
      p.resource_key,
      p.module,
      p.origin,
      p.evidence,
      p.source_time,
      p.valid_from,
      p.valid_to,
      p.recorded_at,
      p.superseded_at,
      p.extracted,
      p.confidence,
      NULL,
      0,
      ${principalExpr},
      NULL
    FROM knowledge_provenance p
    JOIN knowledge_relations r ON r.workspace_id = p.workspace_id AND r.id = p.relation_id
    JOIN knowledge_entities ef ON ef.workspace_id = r.workspace_id AND ef.id = r.from_id
    JOIN knowledge_entities et ON et.workspace_id = r.workspace_id AND et.id = r.to_id
    ON CONFLICT (workspace_id, id) DO NOTHING;
  `;
};

const migration686 = (engine: "sqlite" | "postgres") => {
  const big = engine === "sqlite" ? "INTEGER" : "BIGINT";
  const revExpr = engine === "sqlite"
    ? "json_extract(passage, '$.revision')"
    : "passage::jsonb->>'revision'";
  const updatedExpr = engine === "sqlite"
    ? "CAST(json_extract(passage, '$.updatedAt') AS INTEGER)"
    : "NULLIF(passage::jsonb->>'updatedAt', '')::bigint";

  return `
    ALTER TABLE knowledge_passages ADD COLUMN document_version TEXT;
    ALTER TABLE knowledge_passages ADD COLUMN version_valid_from ${big};
    ALTER TABLE knowledge_passages ADD COLUMN version_valid_to ${big};
    ALTER TABLE knowledge_passages ADD COLUMN recorded_at ${big} NOT NULL DEFAULT 0;

    UPDATE knowledge_passages
    SET
      document_version = COALESCE(
        (SELECT m.passage_revision FROM knowledge_resources m
         WHERE m.workspace_id = knowledge_passages.workspace_id AND m.resource_key = knowledge_passages.resource_key),
        ${revExpr}
      ),
      version_valid_from = COALESCE(
        (SELECT m.passage_updated_at FROM knowledge_resources m
         WHERE m.workspace_id = knowledge_passages.workspace_id AND m.resource_key = knowledge_passages.resource_key),
        ${updatedExpr},
        0
      ),
      recorded_at = COALESCE(
        (SELECT m.passage_updated_at FROM knowledge_resources m
         WHERE m.workspace_id = knowledge_passages.workspace_id AND m.resource_key = knowledge_passages.resource_key),
        ${updatedExpr},
        0
      )
    WHERE document_version IS NULL;

    CREATE INDEX knowledge_passages_version_valid ON knowledge_passages (workspace_id, version_valid_from, version_valid_to);

    CREATE TABLE knowledge_passage_versions (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      module TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      document_version TEXT NOT NULL,
      version_valid_from ${big} NOT NULL,
      version_valid_to ${big},
      recorded_at ${big} NOT NULL,
      retained INTEGER NOT NULL DEFAULT 1,
      purged_at ${big},
      passage TEXT NOT NULL,
      words TEXT NOT NULL,
      field TEXT NOT NULL DEFAULT 'body',
      PRIMARY KEY (workspace_id, id)
    );
    CREATE INDEX knowledge_passage_versions_valid ON knowledge_passage_versions (workspace_id, version_valid_from, version_valid_to);
    CREATE INDEX knowledge_passage_versions_resource ON knowledge_passage_versions (workspace_id, resource_key, version_valid_from);

    CREATE TABLE knowledge_conflicts (
      workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      fact_key TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      predicate TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
      fact_ids_json TEXT NOT NULL,
      overlap_start ${big} NOT NULL,
      overlap_end ${big},
      assigned_to_owner_id TEXT,
      resolved_winning_fact_id TEXT,
      resolved_by TEXT,
      resolved_at ${big},
      resolution_note TEXT,
      created_at ${big} NOT NULL,
      updated_at ${big} NOT NULL,
      PRIMARY KEY (workspace_id, id)
    );
    CREATE INDEX knowledge_conflicts_status ON knowledge_conflicts (workspace_id, status, updated_at DESC);
    CREATE INDEX knowledge_conflicts_fact_key ON knowledge_conflicts (workspace_id, fact_key, status);
    CREATE INDEX knowledge_conflicts_owner ON knowledge_conflicts (workspace_id, assigned_to_owner_id, status);
  `;
};

const migration687 = (big: "INTEGER" | "BIGINT") => `
  ALTER TABLE pending_changes ADD COLUMN known_at ${big};
  UPDATE pending_changes SET known_at = created_at WHERE known_at IS NULL;
  CREATE INDEX pending_changes_known_at ON pending_changes (workspace_id, known_at);
`;

// Publish the time window once per source version. The publication epoch orders edits even
// when several commits have the same millisecond timestamp. Older archives remain self-contained.
const sparseVersions = `
  ALTER TABLE cluster_nodes ADD COLUMN storage_revision INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE knowledge_resources ADD COLUMN history_generation BIGINT;
  ALTER TABLE knowledge_passages ADD COLUMN first_generation BIGINT;
  ALTER TABLE knowledge_passage_versions ADD COLUMN first_generation BIGINT;
  ALTER TABLE knowledge_passage_versions ADD COLUMN until_generation BIGINT;
  CREATE TABLE knowledge_document_versions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    resource_key TEXT NOT NULL, generation BIGINT NOT NULL,
    module TEXT NOT NULL, resource_type TEXT NOT NULL, document_version TEXT NOT NULL,
    version_valid_from BIGINT NOT NULL, version_valid_to BIGINT, recorded_at BIGINT NOT NULL,
    retained INTEGER NOT NULL DEFAULT 1, purged_at BIGINT,
    PRIMARY KEY (workspace_id, resource_key, generation)
  );
  CREATE UNIQUE INDEX knowledge_document_head ON knowledge_document_versions(workspace_id, resource_key)
    WHERE version_valid_to IS NULL;
  CREATE INDEX knowledge_document_windows ON knowledge_document_versions(workspace_id, version_valid_from, version_valid_to);`;

export const knowledgeBitemporalMigrations: Migration[] = [
  {
    id: 685,
    name: "knowledge: bitemporal fact intervals, provenance columns and lossless backfill (BP68 U.1/U.7)",
    sqlite: migration685("sqlite"),
    postgres: migration685("postgres"),
  },
  {
    id: 686,
    name: "knowledge: passage version intervals, historical version archive and conflicts queue (BP68 U.1/U.5)",
    sqlite: migration686("sqlite"),
    postgres: migration686("postgres"),
  },
  {
    id: 687,
    name: "copilot: capture bitemporal known_at on pending-change decision records (BP68 U.8/N.6)",
    sqlite: migration687("INTEGER"),
    postgres: migration687("BIGINT"),
  },
  {
    id: 861,
    name: "knowledge: share unchanged passages across document versions",
    sqlite: sparseVersions,
    postgres: sparseVersions + `
      CREATE FUNCTION cluster_check_storage_revision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        NEW.storage_revision=COALESCE(NULLIF(current_setting('workspace.storage_revision',true),''),'0')::integer;
        IF NEW.storage_revision<861 THEN
          LOCK TABLE knowledge_document_versions IN SHARE MODE;
          IF EXISTS (SELECT 1 FROM knowledge_document_versions) THEN
            RAISE EXCEPTION 'This node cannot read shared knowledge history. Use a release supporting storage revision 861 or later.';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER cluster_check_storage_revision BEFORE UPDATE OF version ON cluster_nodes
        FOR EACH ROW EXECUTE FUNCTION cluster_check_storage_revision();
      CREATE FUNCTION knowledge_guard_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'A newer index worker must publish this document to preserve its history';
      END $$;
      CREATE TRIGGER knowledge_guard_history BEFORE UPDATE OF passage_revision ON knowledge_resources
        FOR EACH ROW WHEN (OLD.history_generation IS NOT NULL AND OLD.history_generation=NEW.history_generation)
        EXECUTE FUNCTION knowledge_guard_history();`,
  },
];

export const knowledgeBitemporalTables = [
  "knowledge_facts",
  "knowledge_passage_versions",
  "knowledge_document_versions",
  "knowledge_conflicts",
] as const;
