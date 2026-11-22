import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import pg from "pg";
import { personPart, RECORD } from "../../modules/chat/server/providers/matrix.ts";

interface Sample { id: string; group: number; acknowledged: number | null; }
export async function reconcile(samples: Sample[], rooms: string[], users: string[]) {
  const base = new URL(process.env.WORKSPACE_CHAT_MATRIX_URL!);
  assert.equal(base.hostname, "127.0.0.1");
  assert.equal(process.env.WORKSPACE_TEST_MATRIX, "tuwunel");
  const client = new pg.Client({ connectionString: process.env.CHAT_LOAD_POSTGRES_URL });
  await client.connect();
  try {
    const wanted = new Set(samples.map(x => x.id));
    assert.equal(wanted.size, 1000);
    const providerEvents = new Map<string,string>(), indexEvents = new Map<string,string>();
    const indexed = await client.query("SELECT id,event_id FROM chat_messages WHERE workspace_id='default' AND id=ANY($1::text[])", [[...wanted]]);
    for (const row of indexed.rows) indexEvents.set(row.id, row.event_id);
    for (const [group, room] of rooms.entries()) {
      const actual = await client.query("SELECT room_id FROM chat_conversations WHERE workspace_id='default' AND id=$1", [room]);
      const roomId = actual.rows[0].room_id;
      const encode = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
      const claims = encode({alg:"HS256",typ:"JWT"})+"."+encode({sub:personPart("default",users[group*500]),iss:"open-workspace",aud:"open-workspace-chat",exp:Math.floor(Date.now()/1000)+600});
      const token = claims+"."+createHmac("sha256",process.env.WORKSPACE_CHAT_MATRIX_JWT_KEY!).update(claims).digest("base64url");
      const login = await fetch(new URL("/_matrix/client/v3/login",base),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({type:"org.matrix.login.jwt",token,device_id:"CAT27READBACK"})});
      assert.equal(login.status,200);
      const { access_token } = await login.json();
      const senders = new Set(samples.filter(s=>s.group===group).map(s=>s.id));
      const path = new URL("/_matrix/client/v3/rooms/"+encodeURIComponent(roomId)+"/messages",base);
      path.searchParams.set("dir","b");path.searchParams.set("limit","100");
      let examined=0;
      for(let page=0;page<15 && senders.size>0;page++) {
        const response=await fetch(path,{headers:{authorization:"Bearer "+access_token}});
        assert.equal(response.status,200);
        const result=await response.json();
        for(const event of result.chunk) {
          examined++;
          const id=event.content?.[RECORD]?.id;
          if (!wanted.has(id)) continue;
          assert.ok(!providerEvents.has(id) || providerEvents.get(id)===event.event_id,"one event ID per transaction");
          providerEvents.set(id,event.event_id); senders.delete(id);
        }
        if (!result.end || result.end===path.searchParams.get("from") || !result.chunk.length) break;
        path.searchParams.set("from",result.end);
      }
      console.log("CHAT_ROOM_RECONCILIATION",JSON.stringify({group,transactions:500,found:500-senders.size,examined}));
    }
    const summary = samples.reduce((counts,s) => {
      const a=providerEvents.get(s.id), b=indexEvents.get(s.id);
      if (a&&b) assert.equal(a,b,"provider event matches projected event");
      const key=[s.acknowledged===null?"unconfirmed":"confirmed",a?"providerSeen":"providerUnseen",b?"indexed":"unindexed"].join("_");
      counts[key]=(counts[key]??0)+1;return counts;
    },{} as Record<string,number>);
    console.log("CHAT_FINAL_DISPOSITIONS",JSON.stringify(summary));
  } finally { await client.end(); }
}
