import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFile, readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { accountsServer, PAGE } from "../apps/api/src/testing.ts";
const digest=s=>createHash("sha256").update(s).digest("hex");
const stats=[];
const capture=new Map();
let active;
const baseQuery=pg.Client.prototype.query;
pg.Client.prototype.query=function(...args) {
  const sql=typeof args[0]==="string"?args[0]:args[0]?.text;
  if (!active || !sql) return baseQuery.apply(this,args);
  const rank=sql.includes("WITH candidates AS"), catalog=sql.includes("users.name AS owner_name FROM files");
  if (!rank && !catalog) return baseQuery.apply(this,args);
  const row=active, now=performance.now(), type=rank?"rank":"catalog";
  const key=row.query+" page "+(row.rankCalls+1);
  if(rank && row.rankCalls<2 && !capture.has(key))capture.set(key,[sql,Array.isArray(args[1])?args[1]:[]]);
  row[type+"Calls"]++;
  const done=result=>{row[type+"Ms"]+=performance.now()-now; row[type+"Rows"]+=result?.rowCount??0;};
  if(typeof args.at(-1)==="function") {
   const cb=args.at(-1);args[args.length-1]=(...v)=>{done(v[1]);return cb(...v); };return baseQuery.apply(this,args);
  }
  const out=baseQuery.apply(this,args);return out?.then?out.then(result=>{done(result);return result;}):out;
};
test("private search diagnostic",async t=>{
 const url=await readFile(process.env.KG_CONNECTION,"utf8");
 const {server,database}=await accountsServer(t,{WORKSPACE_DATABASE:"postgres",WORKSPACE_DATABASE_URL:url,
   WORKSPACE_MODULES:"organization,authorization,files,drive,office,exchange,knowledge",WORKSPACE_WORKER:"off"});
 const base=await server.app.listen({port:0,host:"127.0.0.1"});
 const cases=JSON.parse(await readFile(process.env.KG_RESULT_DIR+"/oracle.json","utf8"));
 const hdr=new Map();
 for(const user of ["reader","private-owner"]) {
  const val=randomBytes(24).toString("hex"),now=Date.now();await database.accounts.putSession(digest(val),user,now,now+3600000);
  hdr.set(user,{origin:PAGE,cookie:"ow_session="+val,"content-type":"application/json"});
 }
 for(let cycle=-1;cycle<4;cycle++)for(const [label,q,user,expected] of cases) {
  const row={query:label,rankCalls:0,rankMs:0,rankRows:0,catalogCalls:0,catalogMs:0,catalogRows:0};
  const start=performance.now(),cpu=process.cpuUsage();active=row;
  try {
   const res=await fetch(base+"/workspace-api/capabilities/knowledge.search",{method:"POST",headers:hdr.get(user),body:JSON.stringify({query:q,limit:10})});
   const body=await res.json();assert.equal(res.status,200);assert.deepEqual(body.passages.map(p=>({id:p.id,resource:p.resource.id,anchor:p.anchor,text:p.text})),expected);
  } finally {active=undefined;}
  const used=process.cpuUsage(cpu);row.cpuMs=(used.user+used.system)/1000;row.wallMs=performance.now()-start;if(cycle>=0) {
   stats.push(row);
   await writeFile(process.env.KG_RESULT_DIR+"/"+process.env.KG_DIAG_VARIANT+".progress.json",JSON.stringify(stats));
   console.log(process.env.KG_DIAG_VARIANT, cycle, label, JSON.stringify(row));
  }
 }
 const plans=[];
 const client=new pg.Client({connectionString:url});await client.connect();
 try {for(const [name,[query,args]] of capture) {
  const z=await client.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+query,args);
  plans.push([name,z.rows[0]["QUERY PLAN"][0]]);
 }}finally{await client.end();}
 await writeFile(process.env.KG_RESULT_DIR+"/"+process.env.KG_DIAG_VARIANT+".json",JSON.stringify({stats,plans},null,2));
});
