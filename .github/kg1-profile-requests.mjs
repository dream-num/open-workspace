import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { accountsServer, PAGE } from "../apps/api/src/testing.ts";
const digest = value => createHash("sha256").update(value).digest("hex");
const root = process.env.KG_RESULT_DIR;
const mode = process.env.KG_DIAG_VARIANT;
const query = pg.Client.prototype.query;
let sample;
pg.Client.prototype.query = function(...args) {
  const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
  if (sample && sql?.includes("first_hits AS MATERIALIZED")) sample.rankCalls++;
  if (sample && sql?.includes("AS requested(id,position)")) sample.versionChecks++;
  return query.apply(this, args);
};
test("separate distinct lexical queries from their warmed repetitions", async t => {
  const {server,database} = await accountsServer(t, {WORKSPACE_DATABASE:"postgres",
    WORKSPACE_DATABASE_URL:await readFile(process.env.KG_CONNECTION,"utf8"),
    WORKSPACE_MODULES:"organization,authorization,files,drive,office,exchange,knowledge",WORKSPACE_WORKER:"off"});
  const serverURL = await server.app.listen({port:0,host:"127.0.0.1"});
  const cases = JSON.parse(await readFile(root+"/oracle.json","utf8"));
  for(const q of ["vendor","upcoming renewal","agreement renewal","component supplier","the component","operations review",
    "vendor supplier","terms review","component indemnification","upcoming vendor","private unrelated","原価 更新"]) {
    cases.push(["distinct "+q,q,"reader",null]);
  }
  const headers = new Map();
  for(const actor of ["reader","private-owner"]) {
    const raw = randomBytes(24).toString("hex"),now=Date.now();await database.accounts.putSession(digest(raw),actor,now,now+3600000);
    headers.set(actor,{origin:PAGE,cookie:"ow_session="+raw,"content-type":"application/json"});
  }
  const baseline = mode==="original"?{}:JSON.parse(await readFile(root+"/original-responses.json","utf8"));
  const stats=[];
  for(let repeat=0;repeat<5;repeat++) {
    for(const [name,q,actor,expected] of cases) {
      const row={name,query:q,actor,repeat,rankCalls:0,versionChecks:0};sample=row;
      const start=performance.now();
      let body;
      try {
        const res=await fetch(serverURL+"/workspace-api/capabilities/knowledge.search",{
          method:"POST",headers:headers.get(actor),body:JSON.stringify({query:q,limit:10})});
        body=await res.json();assert.equal(res.status,200);
        row.elapsedMs=performance.now()-start;
      } finally {sample=undefined;}
      if(expected) assert.deepEqual(body.passages.map(p=>({id:p.id,resource:p.resource.id,anchor:p.anchor,text:p.text})),expected);
      const signature=digest(JSON.stringify({passages:body.passages,hasNext:!!body.nextCursor}));
      if(mode==="original"&&repeat===0) baseline[name]=signature;
      assert.equal(signature,baseline[name],name);
      stats.push(row);
    }
    await writeFile(root+"/"+mode+"-samples.json",JSON.stringify(stats,null,2));
  }
  if(mode==="original") await writeFile(root+"/original-responses.json",JSON.stringify(baseline,null,2));
});
