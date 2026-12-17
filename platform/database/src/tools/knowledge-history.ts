import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Database from "libsql";
import pg from "pg";
import { historicalPassages } from "../knowledge-versions.ts";

type Target = { directory: string } | { url: string };
type Session = { run(sql: string): Promise<void>; count(sql: string): Promise<number> };

/** Expand retained intervals while the installation is stopped. Older binaries read the version
 * columns on each passage and the archived JSON directly. Never recover a purged body. */
async function expand(session: Session, postgres: boolean, apply: boolean) {
  await session.run(postgres ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    if (postgres) {
      await session.run(`LOCK TABLE knowledge_resources, knowledge_document_versions,
        knowledge_passages, knowledge_passage_versions IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    }
    const versions = await session.count("SELECT COUNT(*) AS n FROM knowledge_document_versions");
    // A retained document does not establish current access to every derived passage.
    // Remove the entire posting (including quotes and vectors) before expanding any window.
    // Previous releases wrote comment anchors without the currentOnly marker.
    const currentOnly = postgres
      ? `(COALESCE(passage::jsonb->>'currentOnly','false')='true'
          OR COALESCE(passage::jsonb#>>'{anchor,kind}','')='comment')`
      : `(COALESCE(json_extract(passage,'$.currentOnly'),0)=1
          OR COALESCE(json_extract(passage,'$.anchor.kind'),'')='comment')`;
    const live = await session.count(`SELECT COUNT(*) AS n FROM knowledge_passages WHERE ${currentOnly}`);
    const archived = await session.count(`SELECT COUNT(*) AS n FROM knowledge_passage_versions WHERE retained=1 AND ${currentOnly}`);
    if (apply && (live || archived)) {
      await session.run("UPDATE knowledge_epochs SET generation=generation+1");
      await session.run(`UPDATE knowledge_resources SET term_counts=NULL,source_checkpoint=NULL,history_generation=NULL
        WHERE (workspace_id,resource_key) IN (SELECT workspace_id,resource_key FROM knowledge_passages WHERE ${currentOnly})`);
      await session.run(`DELETE FROM knowledge_passages WHERE ${currentOnly}`);
      await session.run(`DELETE FROM knowledge_passage_versions WHERE retained=1 AND ${currentOnly}`);
    }
    const retained = await session.count(`SELECT COUNT(*) AS n FROM ${historicalPassages} v
      WHERE v.generation IS NOT NULL${apply ? "" : " AND NOT (" + currentOnly + ")"}`);
    const purged = await session.count("SELECT COUNT(*) AS n FROM knowledge_document_versions WHERE retained=0");
    if (versions && apply) {
      const passage = postgres
        ? `(v.passage::jsonb || jsonb_build_object('revision',v.document_version,'updatedAt',v.version_valid_from,
             'documentVersion',v.document_version,'versionValidFrom',v.version_valid_from,'versionValidTo',v.version_valid_to))::text`
        : `json_set(v.passage,'$.revision',v.document_version,'$.updatedAt',v.version_valid_from,
             '$.documentVersion',v.document_version,'$.versionValidFrom',v.version_valid_from,'$.versionValidTo',v.version_valid_to)`;
      const columns = `workspace_id,id,passage_id,resource_key,module,resource_type,document_version,
        version_valid_from,version_valid_to,recorded_at,retained,purged_at,passage,words,field`;
      // Generations are workspace-wide, so different windows of the same value remain distinct.
      const before = await session.count("SELECT COUNT(*) AS n FROM knowledge_passage_versions WHERE first_generation IS NULL");
      await session.run(`INSERT INTO knowledge_passage_versions(${columns})
        SELECT workspace_id,'expanded.' || generation || '.' || passage_id,passage_id,resource_key,module,resource_type,
          document_version,version_valid_from,version_valid_to,recorded_at,1,NULL,${passage},words,field
        FROM ${historicalPassages} v WHERE generation IS NOT NULL`);
      await session.run(`INSERT INTO knowledge_passage_versions(${columns})
        SELECT workspace_id,'purged.' || generation,'',resource_key,module,resource_type,document_version,
          version_valid_from,version_valid_to,recorded_at,0,purged_at,'{"text":""}','','body'
        FROM knowledge_document_versions WHERE retained=0`);
      const after = await session.count("SELECT COUNT(*) AS n FROM knowledge_passage_versions WHERE first_generation IS NULL");
      if (after !== before + retained + purged) throw new Error("Incomplete history expansion.");
      await session.run(`UPDATE knowledge_passages AS p SET document_version=d.document_version,
          version_valid_from=d.version_valid_from,recorded_at=d.recorded_at,first_generation=NULL
        FROM knowledge_document_versions d WHERE d.workspace_id=p.workspace_id AND d.resource_key=p.resource_key
          AND d.version_valid_to IS NULL AND p.first_generation<=d.generation`);
      if (await session.count("SELECT COUNT(*) AS n FROM knowledge_passages WHERE first_generation IS NOT NULL")) {
        throw new Error("A live passage has no matching document head.");
      }
      await session.run("DELETE FROM knowledge_passage_versions WHERE first_generation IS NOT NULL");
      await session.run("DELETE FROM knowledge_document_versions");
    }
    if (apply) await session.run("UPDATE knowledge_resources SET history_generation=NULL WHERE history_generation IS NOT NULL");
    await session.run(apply ? "COMMIT" : "ROLLBACK");
    return { versions, retained, purged, excluded: live + archived };
  } catch (error) {
    await session.run("ROLLBACK");
    throw error;
  }
}

export async function expandKnowledgeHistory(target: Target, apply = false) {
  if ("url" in target) {
    const client = new pg.Client({ connectionString: target.url });
    await client.connect();
    try {
      return await expand({
        async run(sql) { await client.query(sql); },
        async count(sql) { return Number((await client.query(sql)).rows[0].n); },
      }, true, apply);
    } finally { await client.end(); }
  }
  const filename = resolve(target.directory, "workspace.sqlite");
  if (!existsSync(filename)) throw new Error("The selected data directory has no workspace.sqlite.");
  const db = new Database(filename);
  try {
    return await expand({
      async run(sql) { db.exec(sql); },
      async count(sql) { return Number((db.prepare(sql).get() as { n: number }).n); },
    }, false, apply);
  } finally { db.close(); }
}

if (import.meta.main) {
  const mode = process.argv[2];
  const { WORKSPACE_DATABASE, WORKSPACE_DATABASE_URL, WORKSPACE_DATA } = process.env;
  if (process.argv.length !== 3 || (mode !== "--plan" && mode !== "--apply")) {
    throw new Error("Use --plan to estimate the expansion or --apply on a stopped installation.");
  }
  const target = WORKSPACE_DATABASE === "postgres" && WORKSPACE_DATABASE_URL ? { url: WORKSPACE_DATABASE_URL }
    : WORKSPACE_DATABASE === "sqlite" && WORKSPACE_DATA ? { directory: WORKSPACE_DATA } : undefined;
  if (!target) throw new Error("Set WORKSPACE_DATABASE and its explicit WORKSPACE_DATABASE_URL or WORKSPACE_DATA.");
  console.log(await expandKnowledgeHistory(target, mode === "--apply"));
}
