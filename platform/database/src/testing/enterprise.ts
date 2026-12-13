import { createHash, randomBytes } from "node:crypto";
import { postgresAccounts } from "../postgres/accounts.ts";
import { openPostgres } from "../postgres/database.ts";
import { workspaceMigrations } from "../schema/index.ts";

/** Only for a fresh database from startTestPostgres. Bulk load outside the measured HTTP interval. */
export async function seedEnterprise(url: string, seats: number, active: number, large = false) {
  const database = await openPostgres(url, workspaceMigrations);
  try {
    const connection = await database.pool.connect();
    const counts: Record<string, number> = {};
    const expected = new Map<string, number>();
    const people = Array.from({ length: active }, (_, i) => "u" + (2 + Math.floor(i * (seats - 1) / active)));
    try {
      // Repeatable Box-Muller samples. Keep at least one row per person so empty responses fail validation.
      await connection.query("SELECT setseed(0.46)");
      await connection.query(`CREATE TEMP TABLE population AS
        SELECT 'u' || i AS person, i,
          greatest(1, round(10 + 3 * sqrt(-2 * ln(1-random())) * cos(2*pi()*random()))::integer) AS n
        FROM generate_series(1, $1::integer) i`, [seats]);
      await connection.query("ANALYZE population");
      // Keep foreign-key trigger queues bounded on the multi-million-row profile.
      const expand = async (key: string, factor: number, statement: (rows: string) => string) => {
        const size = large ? "n * " + factor : key === "decisions" || key === "runs" ? "1" : "n";
        counts[key] = 0;
        for (let start = 1; start <= seats; start += 5000) {
          const rows = `(SELECT person, i, j, person || '-' || j AS key
            FROM population, generate_series(1, ${size}) j
            WHERE i >= $1 AND i < $2) expanded`;
          counts[key] += (await connection.query(statement(rows), [start, start + 5000])).rowCount!;
        }
      };
      const sample = await connection.query<{ person: string; n: number }>("SELECT person,n FROM population WHERE person = ANY($1::text[])", [people]);
      for (const { person, n } of sample.rows) expected.set(person, n);
      const insert = async (key: string, sql: string) => {
        counts[key] = (await connection.query(sql)).rowCount!;
      };
      await insert("users", `INSERT INTO users (id,name,email,created_at,email_verified)
        SELECT person,'Employee ' || person,person || '@example.test',1,1 FROM population`);
      await insert("members", `INSERT INTO memberships (workspace_id,user_id,role,state,source,joined_at)
        SELECT 'default',person,CASE WHEN i=1 THEN 'owner' ELSE 'member' END,'active','seed',1 FROM population`);
      if (large) {
        await insert("departments", `INSERT INTO workspace_departments (id,workspace_id,parent_id,name,path,created_at,updated_at)
          SELECT 'd' || i,'default',CASE WHEN i > 1 THEN 'd1' END,'Department ' || i,
            CASE WHEN i=1 THEN '/d1' ELSE '/d1/d' || i END,1,1 FROM generate_series(1,1000) i`);
        await insert("departmentMembers", `INSERT INTO workspace_department_members (workspace_id,department_id,member_id,is_primary,added_at)
          SELECT 'default','d' || (1 + (i-1) % 1000),person,1,1 FROM population`);
      }
      await insert("calendars", `INSERT INTO calendar_calendars (workspace_id,id,owner_id,is_primary,data,version,created_at,updated_at)
        SELECT 'default','primary:' || person,person,1,
          '{"name":"Work","color":"#039be5","timeZone":"UTC","organization":"freeBusy"}',1,1,1 FROM population`);
      await expand("events", 10, rows => `INSERT INTO calendar_events (workspace_id,id,calendar_id,uid,data,first_at,last_at,version,created_by,created_at,updated_at)
        SELECT 'default',key,'primary:' || person,key,
          json_build_object('title',key,'attendees','[]'::json,'attachments','[]'::json,'busy',true,'visibility','default',
            'series',json_build_object('uid',key,'time','{"kind":"zoned","start":"2026-11-20T09:00:00","end":"2026-11-20T10:00:00",
            "timeZone":"UTC","dst":{"skipped":"shiftForward","repeated":"earlier"}}'::json)),
          1795165200000,1795168800000,1,person,1,1
        FROM ${rows}`);
      await insert("lists", `INSERT INTO todo_lists (workspace_id,id,owner_id,is_primary,title,version,created_at,updated_at)
        SELECT 'default','primary:' || person,person,1,'My tasks',1,1,1 FROM population`);
      await expand("tasks", 5, rows => `INSERT INTO todos (workspace_id,id,list_id,owner_id,state,data,version,created_at,updated_at)
        SELECT 'default',person || '-' || j,'primary:' || person,person,'open',
          json_build_object('title','Task ' || j,'busy',true,'position',j,'related','[]'::json,'membersCanEdit',false,
            'createdBy',json_build_object('kind','person','id',person)),1,1,1 FROM ${rows}`);
      await expand("contacts", 5, rows => `INSERT INTO personal_contacts (workspace_id,owner_id,id,contact)
        SELECT 'default',person,key,json_build_object('id',key,'version',1,'name',json_build_object('full',key),
          'emails','[]'::json,'phones','[]'::json,'addresses','[]'::json,'sources',json_build_array(json_build_object('id',key,'provider','personal')))
        FROM ${rows}`);
      await insert("files", `INSERT INTO files (workspace_id,id,owner,kind,name,created_at,modified_at)
        SELECT 'default',person,person,'site','Site ' || person,1,1 FROM population
        UNION ALL SELECT 'default',kind,'u1',kind,kind,1,1 FROM (VALUES ('form'),('base')) f(kind)`);
      await insert("sites", `INSERT INTO site_projects (workspace_id,id,version,editors_publish,created_at,created_by,updated_at,updated_by)
        SELECT 'default',person,n,1,1,author,1,author FROM
          (SELECT *,json_build_object('id',person,'name','Employee ' || person) AS author FROM population) p`);
      await insert("versions", `INSERT INTO site_versions (workspace_id,site_id,version,files,settings,created_at,created_by)
        SELECT 'default',person,j,'[]','{"theme":null,"navigation":[],"logo":null}',j,json_build_object('id',person,'name','Employee ' || person)
        FROM population,generate_series(1,n) j`);
      await insert("forms", `INSERT INTO forms_definitions (workspace_id,id,file_id,base_file_id,table_id,status,title,theme_json,
        sections_json,questions_json,quiz_config_json,publishing_json,post_submit_json,created_by,created_at,updated_at)
        VALUES ('default','survey','form','base','responses','published','Survey','{}','[]','[]','{}','{}','{}','u1',1,1)`);
      await expand("responses", 10, rows => `INSERT INTO forms_responses (workspace_id,id,form_id,base_record_id,respondent_user_id,answers_json,created_at,updated_at)
        SELECT 'default',person || '-' || j,'survey',person || '-' || j,person,'{}',j,j FROM ${rows}`);
      await insert("flows", `INSERT INTO automation_documents (id,workspace_id,name,owner,created_at,enabled)
        VALUES ('review','default','Review','u1',1,1)`);
      await expand("runs", 5, rows => `INSERT INTO automation_document_runs (id,flow_id,workspace_id,revision,mode,state,at,correlation_id,actor,actor_id)
        SELECT key,'review','default',1,'live','waiting',i,key,'{"kind":"person","id":"u1","name":"Employee u1"}','u1' FROM ${rows}`);
      await expand("decisions", 5, rows => `INSERT INTO automation_waits (id,workspace_id,run_id,flow_id,step_key,kind,state,created_at,until_at,details)
        SELECT key,'default',key,'review','ask','decision','pending',i::bigint*1000+j,4102444800000,
          json_build_object('approvers',json_build_array(json_build_object('id',person)),'message','Review',
            'actor','{"kind":"person","id":"u1","name":"Employee u1"}'::json) FROM ${rows}`);
      await expand("workingDecisions", 1, rows => `INSERT INTO decisions (
          id, workspace_id, question, state, source_path, source_json, owner_id, decider_ids_json,
          consulted_ids_json, informed_ids_json, rationale_drafted_by_ai, conditions_json, scope, reversibility,
          time_fields_json, context_completeness_json, reopened_count, recommendation_json, policies_applied_json,
          exceptions_json, assumptions_json, depends_on_ids_json, outcome_steps_json, created_by, created_at, updated_at)
        SELECT key, 'default', key, 'open', 'manual', '{"path":"manual"}', person, '[]', '[]', '[]', 0, '[]',
          'this_case_only', 'reversible', '{}', '{"score":1,"workspaceItemsCount":0,"outsideReferencesCount":0,
          "bySourcePath":{},"knownGaps":[],"partialOutsideWorkspace":false}', 0, '[]', '[]', '[]', '[]', '[]', '[]', person, j, j
        FROM ${rows}`);
      await connection.query("ANALYZE");
    } finally {
      connection.release();
    }
    const accounts = postgresAccounts(database);
    const sessions = [];
    for (const person of people) {
      const token = randomBytes(32).toString("hex");
      await accounts.putSession(createHash("sha256").update(token).digest("hex"), person, Date.now(), Date.now() + 12 * 3_600_000);
      sessions.push({ person, expected: expected.get(person)!, version: 1, cookie: "ow_session=" + token });
    }
    return { counts, sessions };
  } finally {
    await database.close();
  }
}
