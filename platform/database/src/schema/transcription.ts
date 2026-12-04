import type { Migration } from "./migration.ts";

const table = `
  CREATE TABLE transcription_transcripts (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    recording_id TEXT NOT NULL,
    source_revision INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, owner_id, recording_id, source_revision)
  );
`;
export const transcriptMigration: Migration = { id: 289, name: "private transcripts derived from exact recording revisions", sqlite: table, postgres: table };

const corrections = `
  CREATE TABLE transcription_corrections (
    workspace_id TEXT NOT NULL,
    transcript_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    previous TEXT NOT NULL,
    PRIMARY KEY (workspace_id, transcript_id, revision),
    FOREIGN KEY (workspace_id, transcript_id) REFERENCES transcription_transcripts(workspace_id, id) ON DELETE CASCADE
  );
`;
export const transcriptCorrectionsMigration: Migration = { id: 293, name: "original words and attribution before a transcript correction", sqlite: corrections, postgres: corrections };

/*
 * Live transcripts kept while a hosting agent takes notes (MA2; AGH-114; docs/design/agent-host.md, section 7):
 * a transcript names either its recording (`source = 'recording'`, `recording_id` set) or a live call's appointment
 * (`source = 'live'`, `call_id` and `delegation_id` set, `recording_id` null). SQLite cannot drop NOT NULL in place
 * while foreign_keys is on, so corrections are preserved across the table rebuild inside the migration transaction.
 */
const liveSqlite = `
  CREATE TABLE transcription_corrections_backup AS
    SELECT workspace_id, transcript_id, revision, previous FROM transcription_corrections;
  DROP TABLE transcription_corrections;
  CREATE TABLE transcription_transcripts_new (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'recording',
    recording_id TEXT,
    call_id TEXT,
    delegation_id TEXT,
    source_revision INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, owner_id, recording_id, source_revision)
  );
  INSERT INTO transcription_transcripts_new (workspace_id, id, owner_id, source, recording_id, source_revision, revision, body)
    SELECT workspace_id, id, owner_id, 'recording', recording_id, source_revision, revision, body FROM transcription_transcripts;
  DROP TABLE transcription_transcripts;
  ALTER TABLE transcription_transcripts_new RENAME TO transcription_transcripts;
  CREATE UNIQUE INDEX transcription_transcripts_live ON transcription_transcripts (workspace_id, call_id, delegation_id)
    WHERE source = 'live' AND call_id IS NOT NULL AND delegation_id IS NOT NULL;
  CREATE TABLE transcription_corrections (
    workspace_id TEXT NOT NULL,
    transcript_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    previous TEXT NOT NULL,
    PRIMARY KEY (workspace_id, transcript_id, revision),
    FOREIGN KEY (workspace_id, transcript_id) REFERENCES transcription_transcripts(workspace_id, id) ON DELETE CASCADE
  );
  INSERT INTO transcription_corrections (workspace_id, transcript_id, revision, previous)
    SELECT workspace_id, transcript_id, revision, previous FROM transcription_corrections_backup;
  DROP TABLE transcription_corrections_backup;
`;
const livePostgres = `
  ALTER TABLE transcription_transcripts
    ALTER COLUMN recording_id DROP NOT NULL,
    ADD COLUMN source TEXT NOT NULL DEFAULT 'recording',
    ADD COLUMN call_id TEXT,
    ADD COLUMN delegation_id TEXT;
  CREATE UNIQUE INDEX transcription_transcripts_live ON transcription_transcripts (workspace_id, call_id, delegation_id)
    WHERE source = 'live' AND call_id IS NOT NULL AND delegation_id IS NOT NULL;
`;
export const transcriptLiveSourceMigration: Migration = {
  id: 350, name: "live transcripts kept without a recording while a hosting agent takes notes",
  sqlite: liveSqlite, postgres: livePostgres,
};
