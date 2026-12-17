import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { TEXT_READ_LIMIT } from "@open-workspace/core/drive-ai";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { knowledgeOcrMode, knowledgeOcrSettings as keys, type SourcePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { PRIVATE_DATA_SETTING, privateDataRefuses } from "@open-workspace/server-core/data-policy";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Config } from "@open-workspace/server-core/config";
import type { OfficeUploadPassages, UploadPassages } from "@open-workspace/server-core/knowledge";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { KnowledgeRepository } from "./repository.ts";
import type { RegionPolicyService } from "@open-workspace/server-core/region";

const base = { version: 1, retainResetVersion: true, scopes: ["organization"], effect: "live" } as const;
export const ocrSettings: ConfigDefinition[] = [
  { ...base, scopes: ["organization"], key: keys.mode, type: "enum", default: "off", options: ["off", "remote", "local"],
    optionLabels: { off: "Off", remote: "Remote", local: "Local" }, label: "OCR mode",
    description: "Recognize text in images and scanned pages. Remote sends eligible files to the configured Read API. Local only uses this machine. Off keeps selectable PDF text." },
  { ...base, scopes: ["organization"], key: keys.tier, type: "enum", default: "small", options: ["tiny", "small", "medium"],
    optionLabels: { tiny: "Tiny", small: "Small", medium: "Medium" }, label: "Local OCR model",
    description: "PP-OCRv6 requires a local service for the selected model. If it is unavailable, files stay on this machine." },
  { ...base, scopes: ["organization"], key: keys.enabled, type: "boolean", default: false, label: "Index scanned pages and images with OCR",
    description: "Legacy remote OCR switch. Applies only until the first OCR mode selection." },
  { ...base, scopes: ["organization"], key: keys.address, type: "url", label: "Document Intelligence endpoint", description: "The deployment-approved HTTPS origin for the prebuilt-read model." },
  { ...base, scopes: ["organization"], key: keys.region, type: "string", label: "OCR processing region", description: "The provider region used for data residency checks." },
  { ...base, scopes: ["organization"], key: keys.credential, type: "secret", label: "OCR subscription key", description: "A sealed credential for this service origin. Clear it before changing the endpoint." },
  { ...base, scopes: ["organization"], key: keys.maxMiB, type: "integer", default: 16, minimum: 1, maximum: 128,
    label: "Upload text extraction limit (MiB)", description: "Maximum upload size processed by Office conversion, PDF extraction or OCR. Larger uploads remain searchable by name." },
];
const api = "/documentintelligence/documentModels/prebuilt-read";
const versionQuery = "api-version=2024-11-30";
export function ocrOrigin(value: unknown) {
  const url = typeof value === "string" && URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    !(url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
    throw new WorkspaceError("invalid_input", "Enter an HTTPS service origin or a loopback test origin.");
  return url.origin;
}
const unavailable = () => new WorkspaceError("unavailable", "The configured OCR service could not complete this request.", { retryable: true });
type Pdf = (bytes: Uint8Array) => Promise<{ passages: SourcePassage[]; pageCount: number; ocrPages: number[]; redacted?: boolean }>;
interface OcrPage { pageNumber: number; lines?: { content: string }[] }

/** Validate the binary format before an image can be submitted for recognition. */
function isImage(bytes: Uint8Array, mediaType: string) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.includes("%PDF-")) return false;
  const leading = data.subarray(0, 8).toString("hex");
  switch (mediaType) {
    case "image/png": return leading === "89504e470d0a1a0a" && data.toString("ascii", 12, 16) === "IHDR";
    case "image/jpeg": return leading.startsWith("ffd8ff") && data.at(-2) === 0xff && data.at(-1) === 0xd9;
    case "image/tiff": return leading.startsWith("49492a00") || leading.startsWith("4d4d002a");
    case "image/bmp": return data.length >= 26 && leading.startsWith("424d") && data.readUInt32LE(2) === data.length;
    case "image/heif": return data.toString("ascii", 4, 8) === "ftyp" && ["mif1", "msf1", "heic", "heix", "hevc", "hevx"].includes(data.toString("ascii", 8, 12));
    default: return false;
  }
}

async function json(response: Response) {
  if (!response.ok || !response.body) throw unavailable();
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 8 * 1024 * 1024) { await reader.cancel(); throw unavailable(); }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { throw unavailable(); }
  finally { reader.releaseLock(); }
}
/** Use the same UTF-16 source offsets as the Markdown preview, including CRLF and astral characters. */
function markdownPassages(bytes: Uint8Array) {
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return []; }
  if (source.includes("\0")) return [];
  const passages: SourcePassage[] = [];
  // A file with thousands of tiny lines should not create hundreds of thousands of index rows.
  const chunks = source.split(/\r\n?|\n/u, 4097).length > 4096 ? /[\s\S]{1,1024}/gu : /[^\r\n]{1,1024}/gu;
  for (const chunk of source.matchAll(chunks)) {
    const text = chunk[0].trim();
    if (!text) continue;
    const start = chunk.index + chunk[0].indexOf(text);
    passages.push({ key: "markdown:" + start, anchor: { kind: "paragraph", start }, text, language: "und" });
  }
  return passages;
}

export function uploadText(configuration: ConfigurationService, policy: RegionPolicyService | undefined, pdf: () => Pdf | undefined,
  receipts: Pick<KnowledgeRepository, "claimOcr" | "recordOcr" | "forgetOcr">, indexing: (workspace: string, places: readonly ResourceRef[]) => Promise<boolean>,
  retry: (resource: ResourceRef, version: string, pending: boolean) => Promise<void>, local?: Config["localOcr"],
  office?: () => OfficeUploadPassages | undefined) {
  async function settings(workspace: string) {
    const at = { organization: workspace }, reader = await configuration.snapshot(at);
    const versions: number[] = [];
    // Preserve the revision of existing uploads until an administrator changes the OCR settings.
    for (const key of [keys.enabled, keys.address, keys.region, keys.credential, keys.maxMiB])
      versions.push((await reader.stored(key, "organization", at)).version);
    const selected = await reader.resolve(keys.mode, at);
    const modeVersion = (await reader.stored(keys.mode, "organization", at)).version;
    const mode = knowledgeOcrMode(selected, modeVersion, (await reader.resolve(keys.enabled, at)).value === true);
    const model = (await reader.resolve(keys.tier, at)).value;
    const tier = model === "tiny" || model === "medium" ? model : "small";
    const tierVersion = (await reader.stored(keys.tier, "organization", at)).version;
    const privateKinds = configuration.definition(PRIVATE_DATA_SETTING) ? (await reader.resolve(PRIVATE_DATA_SETTING, at)).value as string[] | undefined : undefined;
    const refusal = privateDataRefuses(["files"], privateKinds, { name: "the OCR service", private: mode === "local" });
    let version = versions.join(".") + (refusal ? ":private-files" : "");
    if (modeVersion || tierVersion || selected.source !== "default")
      version += `:${mode}.${modeVersion}.${tierVersion}` + (mode === "local" ? "." + tier : "");
    const maxBytes = Number((await reader.resolve(keys.maxMiB, at)).value ?? 16) * 1024 * 1024;
    if (mode === "local") {
      return { version, refusal, mode, tier, maxBytes, address: local ? "http://127.0.0.1:" + local.port : undefined, region: local?.region };
    }
    const credential = (await reader.resolve(keys.credential, at)).set;
    return { version, refusal, mode, tier, maxBytes, address: credential ? (await reader.resolve(keys.address, at)).value : undefined,
      region: (await reader.resolve(keys.region, at)).value as string | undefined };
  }
  type Binding = Awaited<ReturnType<typeof settings>>;
  async function request(binding: Binding, context: ExecutionContext, path: string, current: () => Promise<boolean>, init: RequestInit = {}) {
    if (binding.refusal) throw new WorkspaceError("forbidden", binding.refusal);
    const origin = ocrOrigin(binding.address);
    const target = { service: "knowledge.ocr", region: binding.region, destination: new URL(origin).hostname };
    for (const action of ["send", "process", "store"] as const) {
      if (action !== "send" && !binding.region && (await policy?.decide(context, action, target))?.limited) throw unavailable();
      await policy?.check(context, action, target);
    }
    const credential = binding.mode === "remote" ? await configuration.secret(keys.credential, { organization: context.workspace }) : undefined;
    const latest = await settings(context.workspace);
    if (binding.mode === "off" || binding.mode === "remote" && !credential || latest.address !== binding.address ||
      latest.version !== binding.version || !await current())
      throw new WorkspaceError("precondition_failed", "The OCR source, its permissions or its connection changed.");
    try {
      const headers = new Headers(init.headers);
      if (credential) headers.set("Ocp-Apim-Subscription-Key", credential);
      if (binding.mode === "local") headers.set("X-Workspace-OCR", "1");
      const timeout = binding.mode === "local" && init.method === "POST" ? 30_000 : 8000;
      return await fetch(origin + path, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(timeout) });
    } catch { throw unavailable(); }
  }
  async function test(context: ExecutionContext) {
    const binding = await settings(context.workspace);
    if (binding.mode === "off" || !binding.address) return { state: "not_configured" };
    try {
      if (binding.mode === "local") {
        const model = await json(await request(binding, context, "/ocr/" + binding.tier, async () => true));
        return { state: model?.tier === binding.tier ? "ready" : "unavailable" };
      }
      const model = await json(await request(binding, context, api + "?" + versionQuery, async () => true));
      return { state: model.modelId === "prebuilt-read" ? "ready" : "unavailable" };
    } catch { return { state: "unavailable" }; }
  }
  function canRecognize(binding: Binding, mediaType: string, size: number) {
    if (!binding.address || binding.mode === "off" || binding.refusal || size <= 0 || size > binding.maxBytes) return false;
    return binding.mode !== "local" || ["application/pdf", "image/png", "image/jpeg", "image/bmp"].includes(mediaType);
  }
  // Creation and the first save can race. Share only in-flight work for the same immutable input.
  const imports = new Map<string, Promise<SourcePassage[]>>();
  const localReads = new Map<string, Promise<{ page: number; text: string }[]>>();
  const port: UploadPassages = {
    officeFormat: (name, type) => office?.()?.format(name, type),
    version: async workspace => (await settings(workspace)).version,
    async ocrPolicy(workspace) {
      const binding = await settings(workspace);
      return (mediaType, size) => canRecognize(binding, mediaType, size);
    },
    async read(input) {
      const { resource, places, mediaType } = input;
      const binding = await settings(resource.workspace);
      const current = async () => await indexing(resource.workspace, places) && await input.current();
      if (input.version !== binding.version || input.size <= 0 || input.size > binding.maxBytes || !await current()) return [];
      const context: ExecutionContext = { workspace: resource.workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: ["read"],
        requestId: "knowledge.ocr:" + resource.id };
      async function recognizeLocal(bytes: Uint8Array, mediaType: string, requested: number[], count: number) {
        if (binding.mode !== "local") throw unavailable();
        const response = await request(binding, context, "/ocr/" + binding.tier, current, {
          method: "POST", body: Buffer.from(bytes), headers: { "Content-Type": mediaType,
            "X-OCR-Pages": requested.join(","), "X-OCR-Page-Count": String(count) },
        });
        if (response.status === 429) throw new RetryLater("The local OCR service is busy.", 2000);
        const result = await json(response);
        if (result?.tier !== binding.tier || !Array.isArray(result.pages) || result.pages.length !== requested.length ||
          requested.some((page, index) => result.pages[index]?.page !== page || typeof result.pages[index].text !== "string")) throw unavailable();
        return result.pages as { page: number; text: string }[];
      }
      if (mediaType === "text/markdown") {
        if (input.size > TEXT_READ_LIMIT) return [];
        const bytes = await input.bytes();
        return bytes.byteLength === input.size && await current() ? markdownPassages(bytes) : [];
      }
      if (input.officeFormat) {
        const reader = office?.(), format = input.officeFormat;
        if (!reader) return [];
        const key = JSON.stringify([resource.workspace, resource.id, input.revision, binding.version, format]);
        let job = imports.get(key);
        if (!job) {
          job = input.bytes().then(async bytes => {
            if (bytes.byteLength !== input.size || !await current()) return [];
            if (binding.mode !== "local" || !binding.address || binding.refusal) return reader.read(bytes, format, resource.id);
            // Only local recognition may see an embedded picture. Bound cumulative work across the document.
            let remaining = binding.maxBytes;
            const deadline = Date.now() + 25_000;
            return reader.read(bytes, format, resource.id, async (image, type) => {
              remaining -= image.byteLength;
              if (remaining < 0 || Date.now() > deadline || !canRecognize(binding, type, image.byteLength) || !isImage(image, type)) return "";
              try { return (await recognizeLocal(image, type, [1], 1))[0].text; }
              catch (error) {
                if (!(error instanceof RetryLater) && !(isWorkspaceError(error) && error.code === "unavailable")) throw error;
                remaining = 0;
                if (await current()) await retry(resource, input.revision + ":" + input.version, error instanceof RetryLater);
                return "";
              }
            });
          }).finally(() => imports.delete(key));
          imports.set(key, job);
        }
        const passages = await job;
        if (!await current() || (await settings(resource.workspace)).version !== binding.version)
          throw new WorkspaceError("precondition_failed", "The Office upload changed during indexing.");
        return passages;
      }
      const readPdf = mediaType === "application/pdf" ? pdf() : undefined;
      const recognize = canRecognize(binding, mediaType, input.size);
      if (!readPdf && (!recognize || mediaType === "application/pdf")) return [];
      const bytes = await input.bytes();
      if (bytes.byteLength !== input.size || !await current()) return [];
      if (!readPdf && !isImage(bytes, mediaType)) return [];
      let native: Awaited<ReturnType<Pdf>> | undefined;
      if (readPdf) {
        try { native = input.parsedPdf ?? await readPdf(bytes); }
        catch { return []; } // An unreadable PDF keeps its filename; only parsed pages are eligible for recognition.
      }
      const passages = native ? [...native.passages] : [];
      if (!recognize || native && (native.redacted || !native.ocrPages.length)) return passages;
      try {
        const pages = native ? new Set(native.ocrPages) : undefined;
        if (binding.mode === "local") {
          const requested = pages ? [...pages] : [1];
          // An attachment read can overlap the indexer. Share inference only, never the caller's admission decision.
          const count = native?.pageCount ?? 1;
          const key = JSON.stringify([resource.workspace, resource.id, input.revision, binding.version, mediaType, count, requested]);
          let job = localReads.get(key);
          if (!job) {
            job = recognizeLocal(bytes, mediaType, requested, count).finally(() => localReads.delete(key));
            localReads.set(key, job);
          }
          const recognized = await job;
          if (!await current() || (await settings(resource.workspace)).version !== binding.version) return [];
          for (const { page, text } of recognized) {
            if (text.trim()) passages.push({ key: "ocr:" + page, text: text.trim(), language: "und", anchor: { kind: "page", page } });
          }
          return passages;
        }
        const query = new URLSearchParams(versionQuery);
        if (pages) query.set("pages", [...pages].join(","));
        const job = [resource.workspace, resource.id, input.revision + ":" + binding.version] as const;
        const owner = randomUUID();
        const receipt = await receipts.claimOcr(...job, owner, Date.now());
        let operation = receipt.operation, retry: string | null = null;
        if (!operation) {
          if (!receipt.claimed) throw new RetryLater("Another worker is starting recognition for this upload.", 2000);
          const start = await request(binding, context, api + ":analyze?" + query, current, {
            method: "POST", headers: { "Content-Type": mediaType, "x-ms-client-request-id": owner }, body: Buffer.from(bytes),
          });
          const location = URL.parse(start.headers.get("operation-location") ?? "");
          if (start.status !== 202 || !location || location.origin !== ocrOrigin(binding.address) ||
            !location.pathname.startsWith(api + "/analyzeResults/") || !/^[\w-]+$/.test(location.pathname.slice((api + "/analyzeResults/").length))) throw unavailable();
          operation = location.pathname;
          if (!await receipts.recordOcr(...job, owner, operation)) throw new RetryLater("The OCR worker changed.", 1000);
          retry = start.headers.get("retry-after");
        }
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          await pause(Math.min(5000, Math.max(200, Number(retry ?? 1) * 1000 || 200)));
          const response = await request(binding, context, operation + "?" + versionQuery, current);
          retry = response.headers.get("retry-after");
          if (response.status === 404 || response.status === 410) {
            await receipts.forgetOcr(...job, operation);
            throw unavailable();
          }
          const result = await json(response);
          if (result?.status === "failed" || result?.status === "canceled") {
            await receipts.forgetOcr(...job, operation);
            throw unavailable();
          }
          if (result?.status === "running" || result?.status === "notStarted") continue;
          if (result?.status !== "succeeded" || !Array.isArray(result.analyzeResult?.pages)) throw unavailable();
          if (!await current() || (await settings(resource.workspace)).version !== binding.version) return [];
          for (const page of result.analyzeResult.pages as OcrPage[]) {
            if (!page || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1 || pages && !pages.has(page.pageNumber) || !Array.isArray(page.lines)) continue;
            const text = page.lines.map(line => typeof line?.content === "string" ? line.content : "").join("\n").trim();
            if (text) passages.push({ key: "ocr:" + page.pageNumber, text, language: "und", anchor: { kind: "page", page: page.pageNumber } });
          }
          return passages;
        }
        throw new RetryLater("Document recognition is still in progress.", 5000);
      } catch (error) {
        if (error instanceof RetryLater || isWorkspaceError(error) && error.code === "unavailable") {
          if (await current()) await retry(resource, input.revision + ":" + input.version, error instanceof RetryLater);
        } else if (!isWorkspaceError(error) || !["forbidden", "precondition_failed"].includes(error.code)) throw error;
        // Local PDF paragraphs and the filename remain useful during a slow or unavailable OCR operation.
        return passages;
      }
    },
  };
  return { port, test };
}
