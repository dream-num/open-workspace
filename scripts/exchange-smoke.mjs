#!/usr/bin/env node
// Checks the import and export routes of a running workspace server end to end:
// CSV -> snapshot JSON -> XLSX -> snapshot JSON, and compares a cell on the way back.
// Usage: node scripts/exchange-smoke.mjs [http://127.0.0.1:3010]
const base = `${process.argv[2] ?? "http://127.0.0.1:3010"}/universer-api`;
const SHEET = 2; // UniverType.UNIVER_SHEET

async function upload(name, type, content, source) {
  const form = new FormData();
  form.append("file", new Blob([content], { type }), name);
  const response = await fetch(`${base}/stream/file/upload?size=${content.length}&source=${source}`, { method: "POST", body: form });
  const body = await response.json();
  if (!body.FileId) throw new Error(`upload failed: ${JSON.stringify(body)}`);
  return body.FileId;
}
async function task(path, request) {
  const created = await (await fetch(`${base}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
  })).json();
  if (!created.taskID) throw new Error(`task not created: ${JSON.stringify(created)}`);
  for (let attempt = 0; attempt < 120; attempt++) {
    const state = await (await fetch(`${base}/exchange/task/${created.taskID}`)).json();
    if (state.status === "done") return state;
    if (state.status === "failed") throw new Error(`task failed: ${JSON.stringify(state.error)}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("task timed out");
}
async function download(fileID) {
  const signed = await (await fetch(`${base}/file/${fileID}/sign-url`)).json();
  const response = await fetch(new URL(signed.url, base.replace("/universer-api", "/")));
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const csv = "Item,Quantity\nPens,82\nCards,42\n";
const imported = await task(`/exchange/${SHEET}/import`, { fileID: await upload("stock.csv", "text/csv", csv, 1), outputType: 2 });
const json = await download(imported.import.jsonID);
console.log("import csv -> snapshot JSON:", json.length, "bytes");

// An export reads a snapshot the client uploads for it, as exportSheetBySnapshotAsync does in the browser.
const jsonID = await upload("stock.json", "application/json", json, 1);
const exported = await task(`/exchange/${SHEET}/export`, { jsonID, format: "xlsx" });
const xlsx = await download(exported.export.fileID);
console.log("export -> xlsx:", xlsx.length, "bytes, zip header:", xlsx.subarray(0, 2).toString() === "PK");

const again = await task(`/exchange/${SHEET}/import`, {
  fileID: await upload("stock.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsx, 1), outputType: 2,
});
// Cell data travels as base64 blocks inside the snapshot JSON; decode them before looking for the text.
const snapshot = JSON.parse((await download(again.import.jsonID)).toString("utf8"));
const decoded = JSON.stringify(snapshot, (_key, value) =>
  typeof value === "string" && value.length > 16 && /^[A-Za-z0-9+/=]+$/.test(value) ? Buffer.from(value, "base64").toString("latin1") : value);
if (process.env.DEBUG) console.log(JSON.stringify(snapshot).slice(0, 600));
if (!decoded.includes("Pens") || !decoded.includes("Cards")) throw new Error("the re-imported workbook lost its cells");
console.log("re-import xlsx -> snapshot JSON keeps the cells: ok");
