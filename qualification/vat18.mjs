import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

const wait = ms => new Promise(r=>setTimeout(r,ms));
const file = process.env.VAT18_LOG;
const output = file.replace(/orca\.log$/, "speech-evidence.txt");
const evidence = [];
const wanted = ["Opening microphone", "Listening", "Transcribing", "Transcript ready to review", "Opening microphone", "Listening", "Voice input cancelled"];
const child = fork(resolve("tests/support/voice-server.mjs"), { execArgv:["--experimental-strip-types"], stdio:["ignore","inherit","inherit","ipc"] });
let browser, proxy;
// Drive the states through the public UI. Orca buffers its debug file, so read speech only after a normal shutdown.
async function checkSpeech() {
  // The reader may buffer a partially filled debug block. Stop this isolated process and let it flush.
  process.kill(Number(process.env.VAT18_ORCA_PID), "SIGTERM");
  let lines = [];
  for (let i=0;i<40;i++) {
    const log=await readFile(file,"utf8");
    lines=log.split("\n").filter(line=>/SPEECH OUTPUT/i.test(line));
    if(lines.some(l=>l.toLowerCase().includes(wanted.at(-1).toLowerCase()))) break;
    await wait(200);
  }
  let n=0;
  for(const state of wanted) {
    const pos=lines.findIndex((line,index)=>index>=n && line.toLowerCase().includes(state.toLowerCase()));
    assert.notEqual(pos,-1,"No Orca speech output for "+state);
    n=pos+1;
    const result=state+" <= "+lines[pos].trim();
    console.log(result); evidence.push(result);
  }
}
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
  const {id}=await call("models.connection.create",{name:"Synthetic speech",preset:"openai-compatible",address:"http://127.0.0.1:"+proxy.address().port,private:false,key:"stub-speech-key-for-tests"});
  assert.equal((await call("models.connection.test",{id})).ok,true);
  await call("models.default.set",{kind:"transcription",model:{connection:id,model:"whisper-1"}});
  await call("models.voice.set",{use:"modelsfixture.voice",language:"en-US",ending:"review",silenceSeconds:0});
  assert.equal((await fetch(new URL("/stub/say",speech),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({language:"en",text:"Synthetic example."})})).status,200);
  browser=await chromium.launch({channel:"chrome",headless:false,args:["--force-renderer-accessibility=complete","--use-fake-device-for-media-stream","--disable-dev-shm-usage","--no-sandbox"]});
  const context=await browser.newContext({viewport:{width:1440,height:900},permissions:["microphone"]});
  const page=await context.newPage();
  // Simulates a slow authenticated handshake without changing the rendered component.
  await page.route("**/workspace-api/models/voice/sessions",async route=>{await wait(2200);await route.continue();});
  page.on("console", msg=>{if(msg.text().startsWith("AT keyboard:")) console.log(msg.text());});
  await page.addInitScript(()=>addEventListener("keydown", e=>console.log("AT keyboard:",e.code,e.ctrlKey,e.shiftKey,document.activeElement?.tagName,e.isTrusted),true));
  await page.goto(origin+"/tests/support/voice-composer.html");
  await page.bringToFront();
  await page.getByRole("button",{name:"Start voice input"}).waitFor();
  await page.getByRole("textbox").focus();
  await wait(1500);
  console.log("AT-SPI desktop:",execFileSync("/usr/bin/python3",["-c","import pyatspi; d=pyatspi.Registry.getDesktop(0); print([c.name for c in d])"],{encoding:"utf8"}).trim());
  console.log("Active X window:",execFileSync("xdotool",["getactivewindow","getwindowname"],{encoding:"utf8"}).trim());
  const key=keys=>execFileSync("xdotool",["key","--clearmodifiers",keys]);
  async function focusEditor() {
    for(let i=0;i<14;i++) {
      const focus=await page.evaluate(()=>[document.hasFocus(),document.activeElement?.tagName]);
      if(focus[0] && focus[1]==="TEXTAREA") {console.log("Keyboard focus:",focus);return;}
      console.log("Navigating from:",focus);
      key("Tab"); await wait(250);
    }
    throw Error("Could not reach the composer with Tab");
  }
  const status=page.getByRole("status");
  const state=async(value)=>{await expect(status).toHaveText(value,{timeout:10000});console.log("Workspace state:",value);};
  await focusEditor();
  key("ctrl+shift+s");
  await state("Opening microphone");
  await state("Listening");
  await wait(1800);
  console.log("Stop shortcut focus, without navigating:", await page.evaluate(()=>[document.hasFocus(),document.activeElement?.tagName]));
  key("ctrl+shift+s");
  await state("Transcribing");
  await state("Transcript ready to review");
  assert.match(await page.getByRole("textbox").inputValue(),/Synthetic example/i);
  assert.equal(await page.getByRole("listitem").count(),0);
  await wait(2200);
  await focusEditor();
  key("ctrl+shift+s");
  await state("Opening microphone");
  await state("Listening");
  await wait(1500);
  console.log("Cancel shortcut focus, without navigating:", await page.evaluate(()=>[document.hasFocus(),document.activeElement?.tagName]));
  key("Escape"); await state("Voice input cancelled");
  assert.equal(await page.getByRole("listitem").count(),0);
  await wait(1800);
  async function announced(part) {
    await expect(status).toContainText(part,{timeout:12000});
    wanted.push(part); console.log("Workspace state:",part); await wait(1750);
  }
  async function start() { await focusEditor(); key("ctrl+shift+s"); }
  const use="modelsfixture.voice";
  const prefer=values=>call("models.voice.set",{use,...values});
  const set=(key,value,expectedVersion=0)=>call("admin.setting.change",{key,value,expectedVersion});
  const toggle=async enabled=>{
    const entry=(await call("models.use.list",{})).uses.find(u=>u.id===use);
    await call("models.use.update",{use,expectedVersion:entry.version,enabled});
  };
  // Use the real socket, policy resolution and browser permission manager for the terminal and refusal states.
  await prefer({ending:"send"});
  await start(); await state("Listening"); await wait(1400); key("ctrl+shift+s"); await announced("Sent");
  assert.equal(await page.getByRole("listitem").count(),1);
  await start(); await state("Listening"); child.send("disconnect"); await announced("The connection was lost");
  const cdp=await context.newCDPSession(page);
  const {targetInfo}=await cdp.send("Target.getTargetInfo");
  const permission=setting=>cdp.send("Browser.setPermission",{permission:{name:"microphone"},setting,origin,browserContextId:targetInfo.browserContextId});
  await start(); await state("Listening"); await permission("denied"); await announced("The microphone stopped");
  await start(); await announced("Microphone access was denied");
  await permission("granted");
  // Emulate a missing input device at the browser device boundary. The user and screen reader use the normal page.
  await page.evaluate(()=>{
    const media=navigator.mediaDevices;
    const get=media.getUserMedia.bind(media);
    Object.defineProperty(media,"getUserMedia",{configurable:true,value:async constraints=>{
      Object.defineProperty(media,"getUserMedia",{configurable:true,value:get});
      throw new DOMException("No input device","NotFoundError");
    }});
  });
  await start(); await announced("No microphone is available");
  await set("models.voice.maxSeconds",5);
  await start(); await announced("Voice input reached its time limit");
  async function refused(code,words) {
    const current=await call("models.voice.get",{use});
    assert.equal(current.refusal,code,JSON.stringify(current));
    await start(); await announced(words);
    assert.equal(await page.getByRole("listitem").count(),1);
  }
  await toggle(false); await refused("off","turned off"); await toggle(true);
  await call("models.default.set",{kind:"transcription",model:null}); await refused("no_engine","No model is chosen");
  await call("models.default.set",{kind:"transcription",model:{connection:id,model:"whisper-1"}});
  await set("models.voice.companyOnly",true); await refused("policy","keeps speech in the company"); await set("models.voice.companyOnly",false,1);
  await set("models.voice.monthlySeconds",1); await refused("budget","speech budget for this month is used up");
  await checkSpeech();

} finally {
  await writeFile(output,evidence.join("\n")+"\n");
  if (browser) await browser.close();
  if(proxy) await new Promise(r=>proxy.close(r));
  if(child.connected){const exit=once(child,"exit");child.send("stop");await exit;}
}
