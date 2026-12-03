import type { Migration } from "./migration.ts";

const metadata = `
  ALTER TABLE knowledge_resources ADD COLUMN passage_revision TEXT;
  ALTER TABLE knowledge_resources ADD COLUMN passage_updated_at BIGINT;
  ALTER TABLE knowledge_resources ADD COLUMN source_checkpoint TEXT;
  ALTER TABLE knowledge_resources ADD COLUMN projection_version BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE knowledge_resources ADD COLUMN term_counts TEXT;
  UPDATE knowledge_resources SET projection_version=search_version;
  ALTER TABLE knowledge_passages ADD COLUMN field TEXT NOT NULL DEFAULT 'body';
  CREATE INDEX knowledge_passage_fields ON knowledge_passages(workspace_id,field,resource_key);
  CREATE INDEX knowledge_resource_dates ON knowledge_resources(workspace_id,passage_updated_at);
  CREATE TABLE knowledge_passage_people (
    workspace_id TEXT NOT NULL, person TEXT NOT NULL, passage_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id,person,passage_id),
    FOREIGN KEY(workspace_id,passage_id) REFERENCES knowledge_passages(workspace_id,id) ON DELETE CASCADE
  );
  CREATE INDEX knowledge_passage_people_by_id ON knowledge_passage_people(workspace_id,passage_id);`;

// The native PostgreSQL rank depends on the indexed words. Calculate it once for identical input,
// then use the original opaque passage IDs for its tie break. These are derived indexes, without ACL decisions.
const groupAdditions = (rows: string) => `
  INSERT INTO knowledge_lexical_groups(workspace_id,signature,terms,first_id,passages)
    SELECT workspace_id,word_signature,to_tsvector('simple',min(words)),min(id),count(*) FROM ${rows}
    GROUP BY workspace_id,word_signature ORDER BY workspace_id,word_signature
  ON CONFLICT(workspace_id,signature) DO UPDATE SET
    first_id=least(knowledge_lexical_groups.first_id,excluded.first_id),passages=knowledge_lexical_groups.passages+excluded.passages;`;
const removeGroups = `
  UPDATE knowledge_lexical_groups g SET passages=g.passages-d.removed FROM
    (SELECT workspace_id,word_signature AS signature,count(*) AS removed FROM removed GROUP BY workspace_id,word_signature) d
    WHERE g.workspace_id=d.workspace_id AND g.signature=d.signature;
  DELETE FROM knowledge_lexical_groups g WHERE passages=0 AND (workspace_id,signature) IN
    (SELECT workspace_id,word_signature FROM removed);`;
const signature = `
  CREATE FUNCTION knowledge_word_signature(text) RETURNS bytea LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT sha256(convert_to($1,'UTF8')) $$;
  ALTER TABLE knowledge_passages ADD COLUMN word_signature BYTEA GENERATED ALWAYS AS (knowledge_word_signature(words)) STORED;`;
const postgres = `
  CREATE FUNCTION knowledge_source_terms(text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
    SELECT strip(to_tsvector('simple',COALESCE(string_agg(word,' '),''))) FROM jsonb_object_keys($1::jsonb) AS keys(word) $$;
  ALTER TABLE knowledge_resources ADD COLUMN lexical_terms TSVECTOR GENERATED ALWAYS AS (knowledge_source_terms(term_counts)) STORED;
  CREATE INDEX knowledge_source_lexical ON knowledge_resources USING gin(lexical_terms);
  CREATE FUNCTION knowledge_clear_old_projection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    NEW.source_checkpoint=NULL; NEW.passage_revision=NULL; NEW.passage_updated_at=NULL; NEW.term_counts=NULL; RETURN NEW; END $$;
  CREATE TRIGGER knowledge_old_projection BEFORE UPDATE OF search_version ON knowledge_resources FOR EACH ROW
    WHEN (NEW.projection_version<>NEW.search_version) EXECUTE FUNCTION knowledge_clear_old_projection();
  CREATE TABLE knowledge_lexical_groups (
    workspace_id TEXT NOT NULL, signature BYTEA NOT NULL, terms TSVECTOR NOT NULL, first_id TEXT NOT NULL,
    passages BIGINT NOT NULL, PRIMARY KEY(workspace_id,signature)
  );
  ${groupAdditions("knowledge_passages")}
  CREATE INDEX knowledge_lexical_terms ON knowledge_lexical_groups USING gin(terms);
  CREATE INDEX knowledge_lexical_ids ON knowledge_passages(workspace_id,word_signature,id) INCLUDE(field,module,resource_type);
  CREATE FUNCTION knowledge_lexical_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    ${groupAdditions("added")} RETURN NULL; END $$;
  CREATE FUNCTION knowledge_lexical_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    ${removeGroups} RETURN NULL; END $$;
  CREATE FUNCTION knowledge_lexical_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    ${removeGroups} ${groupAdditions("added")} RETURN NULL; END $$;
  CREATE TRIGGER knowledge_lexical_insert AFTER INSERT ON knowledge_passages REFERENCING NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION knowledge_lexical_insert();
  CREATE TRIGGER knowledge_lexical_delete AFTER DELETE ON knowledge_passages REFERENCING OLD TABLE AS removed
    FOR EACH STATEMENT EXECUTE FUNCTION knowledge_lexical_delete();
  CREATE TRIGGER knowledge_lexical_update AFTER UPDATE ON knowledge_passages REFERENCING OLD TABLE AS removed NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION knowledge_lexical_update();`;

export const knowledgeFieldsMigration: Migration = {
  id: 322, name: "passage search fields, current projection checkpoints and lexical rankings",
  sqlite: metadata + `
    CREATE TRIGGER knowledge_old_projection AFTER UPDATE OF search_version ON knowledge_resources WHEN NEW.projection_version<>NEW.search_version BEGIN
      UPDATE knowledge_resources SET source_checkpoint=NULL,passage_revision=NULL,passage_updated_at=NULL,term_counts=NULL
      WHERE workspace_id=NEW.workspace_id AND resource_key=NEW.resource_key;
    END;
    UPDATE knowledge_resources SET (passage_revision,passage_updated_at)=(SELECT json_extract(passage,'$.revision'),json_extract(passage,'$.updatedAt')
      FROM knowledge_passages p WHERE p.workspace_id=knowledge_resources.workspace_id AND p.resource_key=knowledge_resources.resource_key LIMIT 1);`,
  postgres: signature + metadata + `
    UPDATE knowledge_resources m SET (passage_revision,passage_updated_at)=(SELECT passage::jsonb->>'revision',(passage::jsonb->>'updatedAt')::bigint
      FROM knowledge_passages p WHERE p.workspace_id=m.workspace_id AND p.resource_key=m.resource_key LIMIT 1);` + postgres,
};
