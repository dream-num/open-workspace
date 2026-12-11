import type { Migration } from "./migration.ts";

const tables = (integer: string) => `
  CREATE TABLE knowledge_epochs (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id), generation ${integer} NOT NULL
  );
  CREATE TABLE knowledge_scopes (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id), module TEXT NOT NULL, place TEXT NOT NULL,
    enabled INTEGER NOT NULL, generation ${integer} NOT NULL, PRIMARY KEY(workspace_id,module,place)
  );
  CREATE TABLE knowledge_resources (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id), resource_key TEXT NOT NULL, generation ${integer} NOT NULL,
    module TEXT, PRIMARY KEY(workspace_id,resource_key)
  );
  CREATE TABLE knowledge_places (
    workspace_id TEXT NOT NULL, resource_key TEXT NOT NULL, place TEXT NOT NULL,
    PRIMARY KEY(workspace_id,resource_key,place),
    FOREIGN KEY(workspace_id,resource_key) REFERENCES knowledge_resources(workspace_id,resource_key) ON DELETE CASCADE
  );
  CREATE INDEX knowledge_places_by_place ON knowledge_places(workspace_id,place,resource_key);
  CREATE TABLE knowledge_passages (
    workspace_id TEXT NOT NULL, id TEXT NOT NULL, resource_key TEXT NOT NULL, module TEXT NOT NULL,
    resource_type TEXT NOT NULL, passage TEXT NOT NULL, words TEXT NOT NULL,
    connection TEXT, model TEXT, dimensions INTEGER, embedding TEXT,
    PRIMARY KEY(workspace_id,id),
    FOREIGN KEY(workspace_id,resource_key) REFERENCES knowledge_resources(workspace_id,resource_key) ON DELETE CASCADE
  );
  CREATE INDEX knowledge_passages_resource ON knowledge_passages(workspace_id,resource_key);
  CREATE INDEX knowledge_passages_vectors ON knowledge_passages(workspace_id,connection,model,dimensions);
`;

export const knowledgeMigration: Migration = {
  id: 164, name: "workspace passage index, indexing reservations and scope preferences",
  sqlite: tables("INTEGER") + `
    CREATE VIRTUAL TABLE knowledge_fts USING fts5(words, content='knowledge_passages', content_rowid='rowid');
    CREATE TRIGGER knowledge_text_insert AFTER INSERT ON knowledge_passages BEGIN
      INSERT INTO knowledge_fts(rowid, words) VALUES (new.rowid, new.words);
    END;
    CREATE TRIGGER knowledge_text_delete AFTER DELETE ON knowledge_passages BEGIN
      INSERT INTO knowledge_fts(knowledge_fts, rowid, words) VALUES('delete', old.rowid, old.words);
    END;
  `,
  postgres: tables("BIGINT") + `CREATE INDEX knowledge_text_search ON knowledge_passages USING GIN (to_tsvector('simple',words));`,
};

/*
 * The graph (KG2, decision 0031): entities and relations as two tables, and the provenance of each relation, the
 * resources it was taken from. A relation exists while one source states it, and an entity while a relation names it.
 * `entity` is the entity's reference as JSON; `resource_key` is set for an entity that is a resource, so that its
 * passages are found. `origin` says who stated a fact: `module` for a module's event; a model's reading comes with KG3.
 */
const graph = `
  CREATE TABLE knowledge_entities (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, type TEXT NOT NULL,
    resource_key TEXT, entity TEXT NOT NULL, PRIMARY KEY(workspace_id,id)
  );
  CREATE INDEX knowledge_entities_resource ON knowledge_entities(workspace_id,resource_key);
  CREATE TABLE knowledge_relations (
    workspace_id TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id,id),
    FOREIGN KEY(workspace_id,from_id) REFERENCES knowledge_entities(workspace_id,id),
    FOREIGN KEY(workspace_id,to_id) REFERENCES knowledge_entities(workspace_id,id)
  );
  CREATE INDEX knowledge_relations_from ON knowledge_relations(workspace_id,from_id,id);
  CREATE INDEX knowledge_relations_to ON knowledge_relations(workspace_id,to_id,id);
  CREATE TABLE knowledge_provenance (
    workspace_id TEXT NOT NULL, relation_id TEXT NOT NULL, resource_key TEXT NOT NULL, module TEXT NOT NULL, origin TEXT NOT NULL,
    PRIMARY KEY(workspace_id,relation_id,resource_key,module,origin),
    FOREIGN KEY(workspace_id,relation_id) REFERENCES knowledge_relations(workspace_id,id),
    FOREIGN KEY(workspace_id,resource_key) REFERENCES knowledge_resources(workspace_id,resource_key) ON DELETE CASCADE
  );
  CREATE INDEX knowledge_provenance_resource ON knowledge_provenance(workspace_id,resource_key);
`;

export const knowledgeGraphMigration: Migration = {
  id: 167, name: "knowledge graph: entities, relations and the sources each relation was taken from", sqlite: graph, postgres: graph,
};
const observations = `ALTER TABLE knowledge_provenance ADD COLUMN evidence TEXT;
  ALTER TABLE knowledge_resources ADD COLUMN extraction_revision TEXT;
  ALTER TABLE knowledge_resources ADD COLUMN extraction_generation BIGINT;
  ALTER TABLE knowledge_resources ADD COLUMN extracted_revision TEXT;`;
export const knowledgeEvidenceMigration: Migration = {
  id: 315, name: "revision-bound provenance for model observations", sqlite: observations, postgres: observations,
};
const ranking = `ALTER TABLE knowledge_resources ADD COLUMN search_version BIGINT NOT NULL DEFAULT 0;
  UPDATE knowledge_resources SET search_version=generation;
  CREATE INDEX knowledge_search_versions ON knowledge_resources(workspace_id,search_version,resource_key);
  CREATE TABLE knowledge_search_checkpoints (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id), target TEXT NOT NULL, version BIGINT NOT NULL, resource_key TEXT NOT NULL
  );`;
export const knowledgeSearchMigration: Migration = { id: 319, name: "optional external ranking synchronization checkpoints", sqlite: ranking, postgres: ranking };

const corrections = `CREATE TABLE knowledge_expertise_exclusions (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), person TEXT NOT NULL, relation_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id,relation_id,person)
);`;
export const knowledgeExpertiseMigration: Migration = {
  id: 318, name: "personal exclusions from evidence-backed expertise suggestions", sqlite: corrections, postgres: corrections,
};
export const knowledgeGraphTables = ["knowledge_entities", "knowledge_relations", "knowledge_provenance", "knowledge_expertise_exclusions", "knowledge_search_checkpoints", "knowledge_search_targets"] as const;

const ontologyVersions = `CREATE TABLE knowledge_ontology_versions (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), revision INTEGER NOT NULL, published INTEGER NOT NULL,
  document TEXT NOT NULL, PRIMARY KEY(workspace_id,revision)
);`;
export const knowledgeOntologyMigration: Migration = {
  id: 310, name: "organization ontology drafts and preserved published mappings", sqlite: ontologyVersions, postgres: ontologyVersions,
};

const ocrOperations = `CREATE TABLE knowledge_ocr_operations (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), resource_id TEXT NOT NULL, version TEXT NOT NULL,
  owner TEXT NOT NULL, claimed_until BIGINT NOT NULL, operation TEXT, PRIMARY KEY(workspace_id, resource_id, version)
);
CREATE INDEX knowledge_ocr_expiry ON knowledge_ocr_operations(claimed_until);`;
export const knowledgeOcrMigration: Migration = {
  id: 325, name: "resume the configured OCR operation for an immutable upload revision", sqlite: ocrOperations, postgres: ocrOperations,
};

const notebooks = (integer: string) => `
  CREATE TABLE knowledge_notebooks (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${integer} NOT NULL,
    updated_at ${integer} NOT NULL,
    PRIMARY KEY(workspace_id, id)
  );
  CREATE INDEX knowledge_notebooks_owner ON knowledge_notebooks(workspace_id, owner_id, updated_at DESC);
  CREATE TABLE knowledge_notebook_sources (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    notebook_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    resource_json TEXT,
    passage_id TEXT,
    content TEXT,
    added_by TEXT NOT NULL,
    added_at ${integer} NOT NULL,
    PRIMARY KEY(workspace_id, id),
    FOREIGN KEY(workspace_id, notebook_id) REFERENCES knowledge_notebooks(workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX knowledge_notebook_sources_notebook ON knowledge_notebook_sources(workspace_id, notebook_id, added_at ASC);
  CREATE TABLE knowledge_notebook_notes (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    notebook_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    citations_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL,
    created_at ${integer} NOT NULL,
    updated_at ${integer} NOT NULL,
    PRIMARY KEY(workspace_id, id),
    FOREIGN KEY(workspace_id, notebook_id) REFERENCES knowledge_notebooks(workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX knowledge_notebook_notes_notebook ON knowledge_notebook_notes(workspace_id, notebook_id, created_at DESC);
`;
export const knowledgeNotebookMigration: Migration = {
  id: 565, name: "research notebooks with selected sources and saved cited notes",
  sqlite: notebooks("INTEGER"), postgres: notebooks("BIGINT"),
};
export const knowledgeNotebookTables = ["knowledge_notebooks", "knowledge_notebook_sources", "knowledge_notebook_notes"] as const;
