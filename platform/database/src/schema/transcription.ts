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
