import assert from "node:assert/strict";
import pg from "pg";
import { defaultSpaceSettings } from "@open-workspace/chat-contracts";

/** Keep the probe outside the measured API pools. Report only counts, never task payloads. */
export async function workdayQueues(url: string) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ queue: string; state: string; count: number; oldest_ms: number | null }>(`
      SELECT queue,state,count(*)::int AS count,
        CASE WHEN state IN ('queued','waiting','retrying','running')
          THEN greatest(0,extract(epoch FROM now()) * 1000 - min(created_at))::int END AS oldest_ms
      FROM tasks WHERE queue IN ('events','knowledge.index','automation','copilot.agents')
      GROUP BY queue,state
      UNION ALL
      SELECT 'outbox','undispatched',count(*)::int,
        CASE WHEN count(*) > 0 THEN greatest(0,extract(epoch FROM now()) * 1000 - min(created_at))::int END
      FROM outbox WHERE dispatched_at IS NULL
      UNION ALL
      SELECT 'outbox','dispatched',count(*)::int,NULL FROM outbox WHERE dispatched_at IS NOT NULL
      ORDER BY queue,state`);
    return rows;
  } finally {
    await client.end();
  }
}

/** PostgreSQL 14+ exposes cluster-wide WAL counters. Use an isolated instance
 * for attribution. A reset in the middle of a stage invalidates its delta. */
export async function workdayWal(url: string) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ bytes: string; images: string; syncs: string | null; reset: string }>(
      "SELECT wal_bytes::text AS bytes,wal_fpi::text AS images,to_jsonb(w)->>'wal_sync' AS syncs,stats_reset::text AS reset FROM pg_stat_wal w");
    const [row] = rows;
    return { bytes: Number(row.bytes), images: Number(row.images), syncs: row.syncs === null ? null : Number(row.syncs), reset: row.reset };
  } finally {
    await client.end();
  }
}

// Expand only the freshly seeded enterprise test database. Order the online
// cohort first so room membership and expected fan-out need no directory scan.
export async function seedWorkday(url: string, seats: number, online: string[]) {
  assert.ok(seats >= online.length && online.length >= 10 && seats % 10 === 0);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const counts: Record<string, number> = {};
  try {
    await client.query("BEGIN");
    await client.query(`CREATE TEMP TABLE staff ON COMMIT DROP AS
      SELECT person, serial, row_number() OVER (ORDER BY slot NULLS LAST, serial)::int - 1 AS i,
        'project' || ((serial - 1) / 32) AS word
      FROM (SELECT n AS serial,'u'||n AS person FROM generate_series(1,$1::int) n) employees
        LEFT JOIN unnest($2::text[]) WITH ORDINALITY AS connected(person,slot) USING(person)`, [seats, online]);
    await client.query("CREATE UNIQUE INDEX ON staff(i)");
    await client.query("CREATE UNIQUE INDEX ON staff(person)");
    await client.query("ANALYZE staff");
    const load = async (name: string, query: string, args: unknown[] = []) => {
      counts[name] = (await client.query(query, args)).rowCount!;
    };
    await load("departments", `INSERT INTO workspace_departments (id,workspace_id,parent_id,name,path,created_at,updated_at)
      SELECT 'd'||n,'default',CASE WHEN n>1 THEN 'd1' END,'Department '||n,
        CASE WHEN n=1 THEN '/d1' ELSE '/d1/d'||n END,1,1 FROM generate_series(1,$1::int) n`, [Math.ceil(seats / 100)]);
    await load("assignments", `INSERT INTO workspace_department_members (workspace_id,department_id,member_id,is_primary,added_at)
      SELECT 'default','d'||(1+i/100),person,1,1 FROM staff`);
    // A ring of DMs plus teams, divisions and one all-hands space.
    await client.query(`CREATE TEMP TABLE rooms ON COMMIT DROP AS
      SELECT 'pair-'||i AS id,'direct' AS kind,i,2 AS size FROM staff
      UNION ALL SELECT 'team-'||(i/10),'group',i,10 FROM staff WHERE i%10=0
      UNION ALL SELECT 'dept-'||(i/500),'space',i,least(500,$1::int-i) FROM staff WHERE i%500=0
      UNION ALL SELECT 'company','space',0,$2::int`, [seats, online.length]);
    await load("conversations", `INSERT INTO chat_conversations (workspace_id,id,kind,name,room_id,allows_guests,discoverable,
        settings,direct_key,created_by,created_at,changed_at,last_position,last_activity_at,version)
      SELECT 'default',r.id,kind,CASE WHEN kind='direct' THEN '' ELSE r.id END,'builtin:'||r.id,0,0,$1,
        CASE WHEN kind='direct' THEN least(a.person,b.person)||'|'||greatest(a.person,b.person) END,
        a.person,1,1,0,1,1 FROM rooms r JOIN staff a ON a.i=r.i JOIN staff b ON b.i=(r.i+1)%$2::int`,
    [JSON.stringify(defaultSpaceSettings), seats]);
    await load("participants", `INSERT INTO chat_members (workspace_id,conversation_id,user_id,role,state,first_position,
        history,added_by,added_at,notify,muted,starred,changed_at)
      SELECT 'default',r.id,b.person,CASE WHEN kind='space' AND j=0 THEN 'manager' ELSE 'member' END,
        'active',0,'{"mode":"all"}',a.person,1,'default',0,0,1 FROM rooms r JOIN staff a ON a.i=r.i
        CROSS JOIN LATERAL generate_series(0,r.size-1) j JOIN staff b ON b.i=(r.i+j)%$1::int`, [seats]);

    // Same words across private sources. Preserve the real resource IDs and
    // revisions so every HTTP search must pass live product authorization.
    await load("taskTitles", `UPDATE todos t SET data=jsonb_set(t.data::jsonb,'{title}',to_jsonb(s.word))::text
      FROM staff s WHERE t.workspace_id='default' AND t.id=s.person||'-1'`);
    await load("eventTitles", `UPDATE calendar_events e SET data=jsonb_set(e.data::jsonb,'{title}',to_jsonb(s.word))::text
      FROM staff s WHERE e.workspace_id='default' AND e.id=s.person||'-1'`);
    await client.query(`CREATE TEMP TABLE entries ON COMMIT DROP AS
      SELECT person,person||'-1' AS item,word,module,kind,kind||'-'||person AS pid,
        '["'||kind||'","'||person||'-1",null,null]' AS resource,
        CASE WHEN module='todos' THEN 1 ELSE 1795165200000 END AS stamp
      FROM staff CROSS JOIN (VALUES ('todos','todos.item'),('calendar','calendar.event')) sources(module,kind)`);
    await client.query("INSERT INTO knowledge_epochs (workspace_id,generation) VALUES ('default',1)");
    await load("resources", `INSERT INTO knowledge_resources
        (workspace_id,resource_key,generation,module,passage_revision,passage_updated_at,term_counts,search_version,projection_version)
      SELECT 'default',resource,1,module,'1',stamp,json_build_object(word,1),1,1 FROM entries`);
    await load("passages", `INSERT INTO knowledge_passages (workspace_id,id,resource_key,module,resource_type,words,passage)
      SELECT 'default',pid,resource,module,kind,word,json_build_object('id',pid,'revision','1','updatedAt',stamp,'text',word,
        'language','en','resource',json_build_object('workspace','default','type',kind,'id',item),
        'anchor',CASE WHEN module='todos' THEN json_build_object('kind','task','taskId',item,'listId','primary:'||person)
          ELSE json_build_object('kind','calendarEvent','eventId',item,'calendarId','primary:'||person) END)
      FROM entries`);
    assert.equal(counts.passages, seats * 2);
    assert.equal(counts.taskTitles, seats);
    assert.equal(counts.eventTitles, seats);
    await client.query("COMMIT");
    await client.query("ANALYZE");
    return counts;
  } finally {
    await client.end();
  }
}
