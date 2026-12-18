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
const groupAdditions = (rows: string, vector = "to_tsvector('simple',min(words))") => `
  INSERT INTO knowledge_lexical_groups(workspace_id,signature,terms,first_id,passages)
    SELECT workspace_id,word_signature,${vector},min(id),count(*) FROM ${rows}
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

// Knowledge words are already segmented by Intl.Segmenter and joined with spaces. Building tsvectors directly
// avoids PostgreSQL's default text parser (which delegates character classification to OS LC_CTYPE iswalpha and
// silently drops CJK tokens under locales that do not classify ideographs as alphabetic).
const localeIndependentPostgres = `
  CREATE FUNCTION knowledge_words_vector(text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
    SELECT COALESCE((
      SELECT string_agg('''' || replace(replace(w, '\\', '\\\\'), '''', '''''') || ''':' || least(n, 16383), ' ')::tsvector
      FROM (
        SELECT lower(w) AS w, row_number() OVER (ORDER BY pos) AS n
        FROM unnest(string_to_array($1, ' ')) WITH ORDINALITY AS t(w, pos)
        WHERE w <> '' AND octet_length(lower(w)) <= 2046
      ) tokens
    ), ''::tsvector) $$;
  CREATE OR REPLACE FUNCTION knowledge_source_terms(text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
    SELECT array_to_tsvector(COALESCE(
      array_agg(lower(word)) FILTER (WHERE word <> '' AND octet_length(lower(word)) <= 2046),
      ARRAY[]::text[]
    )) FROM jsonb_object_keys($1::jsonb) AS keys(word) $$;
  UPDATE knowledge_resources SET term_counts=term_counts WHERE term_counts IS NOT NULL;
  CREATE OR REPLACE FUNCTION knowledge_lexical_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    ${groupAdditions("added", "knowledge_words_vector(min(words))")} RETURN NULL; END $$;
  CREATE OR REPLACE FUNCTION knowledge_lexical_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    ${removeGroups} ${groupAdditions("added", "knowledge_words_vector(min(words))")} RETURN NULL; END $$;
  UPDATE knowledge_lexical_groups g SET terms=knowledge_words_vector(src.words)
    FROM (SELECT workspace_id,word_signature,min(words) AS words FROM knowledge_passages GROUP BY workspace_id,word_signature) src
    WHERE g.workspace_id=src.workspace_id AND g.signature=src.word_signature;
  CREATE INDEX knowledge_words_search ON knowledge_passages USING gin(knowledge_words_vector(words));`;

export const knowledgeLexicalTokensMigration: Migration = {
  id: 440, name: "locale-independent lexical vectors for pre-tokenized knowledge words",
  sqlite: "SELECT 1;",
  postgres: localeIndependentPostgres,
};

// A legacy worker may still be writing the single-cluster checkpoint during a rolling upgrade.
const searchTargets = `
  CREATE TABLE knowledge_search_targets (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    target TEXT NOT NULL, version BIGINT NOT NULL, resource_key TEXT NOT NULL,
    PRIMARY KEY(workspace_id,target)
  );
  INSERT INTO knowledge_search_targets(workspace_id,target,version,resource_key)
    SELECT workspace_id,target,version,resource_key FROM knowledge_search_checkpoints;
  ALTER TABLE knowledge_resources ADD COLUMN acl_version BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE knowledge_resources ADD COLUMN purge_version BIGINT NOT NULL DEFAULT 0;
  CREATE INDEX knowledge_acl_versions ON knowledge_resources(workspace_id,acl_version,resource_key);
  CREATE INDEX knowledge_purge_versions ON knowledge_resources(workspace_id,purge_version,resource_key) WHERE purge_version>0;`;

export const knowledgeTargetsMigration: Migration = {
  id: 837, name: "independent keyword index checkpoints and resource access revisions",
  sqlite: searchTargets, postgres: searchTargets,
};

// The GIN index covers known terms. Sources without a vocabulary still need a live check.
export const knowledgeUnknownTermsMigration: Migration = {
  id: 867, name: "index knowledge sources awaiting a vocabulary",
  sqlite: "SELECT 1;",
  postgres: `CREATE INDEX knowledge_unknown_terms ON knowledge_resources(workspace_id,module)
    WHERE module IS NOT NULL AND term_counts IS NULL;`,
};
