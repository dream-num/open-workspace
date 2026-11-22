import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const wait = ms => new Promise(r=>setTimeout(r,ms));
const file = process.env.VAT18_LOG;
const output = file.replace(/orca\.log$/, "speech-evidence.txt");
const evidence = [];
const child = fork(resolve("tests/support/voice-server.mjs"), { execArgv:["--experimental-strip-types"], stdio:["ignore","inherit","inherit","ipc"] });
let browser, proxy;
async function heard(phase, offset) {
  const started = performance.now();
  do {
    const log = (await readFile(file,"utf8")).slice(offset);
    const line = log.split("\n").find(line => /SPEECH OUTPUT/i.test(line) && line.toLowerCase().includes(phase.toLowerCase()));
    if (line) { const result = phase + " <= " + line.trim(); console.log(result); evidence.push(result); return; }
    await wait(125);
  } while (performance.now()-started < 12000);
  throw Error("Orca did not announce " + phase);
}
const cursor=async()=>(await readFile(file,"utf8")).length;
try {
  const [{origin,speech}] = await once(child,"message");
  const call=async(id,input)=>{const r=await fetch(origin+"/workspace-api/capabilities/"+id,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b;};
  // Keep final recognition pending long enough to observe the normal transcribing phase.
  proxy = createServer(async (req,res)=>{
    try {
      const bytes=[];for await(const chunk of req)bytes.push(chunk);
      if(req.url.includes("/audio/transcriptions"))await wait(2200);
      const r=await fetch(speech+req.url,{method:req.method,headers:{"content-type":req.headers["content-type"]??"application/json",authorization:req.headers.authorization??""},...(bytes.length?{body:Buffer.concat(bytes)}:{})});
      res.writeHead(r.status,{"content-type":r.headers.get("content-type")??"application/json"});res.end(Buffer.from(await r.arrayBuffer()));
    }catch(err){res.writeHead(500);res.end(String(err));}
  });
  await new Promise(r=>proxy.listen(0,"127.0.0.1",r));
  const {id}=await call("models.connection.create",{name:"Synthetic speech",preset:"openai-compatible",address:"http://127.0.0.1:"+proxy.address().port,key:"stub-speech-key-for-tests"});
  assert.equal((await call("models.connection.test",{id})).ok,true);
  await call("models.default.set",{kind:"transcription",model:{connection:id,model:"whisper-1"}});
  await call("models.voice.set",{use:"modelsfixture.voice",language:"en-US",ending:"review",silenceSeconds:0});
  await fetch(speech+"/stub/say",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({text:"Synthetic example."})});
  browser=await chromium.launch({channel:"chrome",headless:false,args:["--force-renderer-accessibility=complete","--use-fake-device-for-media-stream","--disable-dev-shm-usage","--no-sandbox"]});
  const context=await browser.newContext({viewport:{width:1440,height:900},permissions:["microphone"]});
  const page=await context.newPage();
  // Simulates a slow authenticated handshake without changing the rendered component.
  await page.route("**/workspace-api/models/voice/sessions",async route=>{await wait(2200);await route.continue();});
  await page.goto(origin+"/tests/support/voice-composer.html");
  await page.bringToFront();
  await page.getByRole("button",{name:"Start voice input"}).waitFor();
  await page.getByRole("textbox").focus();
  await wait(1500);
  console.log("AT-SPI desktop:",execFileSync("/usr/bin/python3",["-c","import pyatspi; d=pyatspi.Registry.getDesktop(0); print([c.name for c in d])"],{encoding:"utf8"}).trim());
  console.log("Active X window:",execFileSync("xdotool",["getactivewindow","getwindowname"],{encoding:"utf8"}).trim());
  const key=keys=>execFileSync("xdotool",["key","--clearmodifiers",keys]);
  const start=await cursor();
  key("ctrl+shift+s");
  await heard("Opening microphone",start);
  await heard("Listening",start);
  await wait(1300);
  const end=await cursor();
  key("ctrl+shift+s");
  await heard("Transcribing",end);
  await heard("Transcript ready to review",end);
  assert.match(await page.getByRole("textbox").inputValue(),/Synthetic example/i);
  assert.equal(await page.getByRole("listitem").count(),0);
  const again=await cursor();
  key("ctrl+shift+s");await heard("Listening",again);
  const cancel=await cursor();
  key("Escape");await heard("Voice input cancelled",cancel);
  assert.equal(await page.getByRole("listitem").count(),0);
} finally {
  await writeFile(output,evidence.join("\n")+"\n");
  if (browser) await browser.close();
  if(proxy) await new Promise(r=>proxy.close(r));
  if(child.connected){const exit=once(child,"exit");child.send("stop");await exit;}
}
