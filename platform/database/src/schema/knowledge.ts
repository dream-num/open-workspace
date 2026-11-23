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
