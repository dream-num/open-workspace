import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateImage } from "ai";
import type { ImageShape } from "@open-workspace/server-core/models";
import { failureOf, ProviderFailure, type Endpoint } from "../providers/index.ts";

/*
 * The engines that draw a picture from a description (BP19; GEN-010): image generation. One kind of service so far,
 * OpenAI's `/images/generations`, which a company's own servers and several providers speak too. A connection's key
 * goes to its own address and nowhere else, and never to a page; the description reaches a provider only through
 * here. No engine keeps the description or the picture.
 */

export interface DrawingRequest {
  model: string;
  /** What the picture shows, already within the length a description may have. */
  prompt: string;
  shape: ImageShape;
  /** Optional source image bytes for image editing / subject isolation (BP28; SAI-007). */
  sourceImage?: { bytes: Uint8Array; mediaType: string };
  /** With a source image: a PNG of its size, transparent where the picture may change. */
  mask?: Uint8Array;
  /** Ask the provider for a transparent PNG background when editing or isolating a subject. */
  transparentBackground?: boolean;
  signal: AbortSignal;
}

export interface DrawingEngine {
  /** One picture: a whole file in memory, with its media type. */
  draw(request: DrawingRequest): Promise<{ bytes: Uint8Array; mediaType: string }>;
}

const trimmed = (address: string) => address.replace(/\/+$/, "");

const extensionFor = (mediaType: string) =>
  mediaType === "image/jpeg" ? "jpg" : mediaType === "image/webp" ? "webp" : "png";

/**
 * The sizes OpenAI's image models draw (platform.openai.com/docs/guides/image-generation): 1024×1024, and
 * 1536×1024 or 1024×1536 for the GPT image models, 1792×1024 or 1024×1792 for DALL·E 3. DALL·E 2 draws squares only.
 */
export function sizeOf(model: string, shape: ImageShape): `${number}x${number}` {
  const id = model.split("/").at(-1) ?? model;
  if (shape === "square" || /^dall-e-2/i.test(id)) return "1024x1024";
  const long = /^dall-e-3/i.test(id) ? 1792 : 1536;
  return shape === "landscape" ? `${long}x1024` : `1024x${long}`;
}

/** A file of a form, over a copy of the bytes that no later write changes. */
const fileOf = (bytes: Uint8Array, type: string) => new Blob([Uint8Array.from(bytes)], { type });

/** OpenAI's GPT image models always answer in base64 and refuse to be asked for it; other models answer an address unless asked. */
const answersBase64 = (model: string) => /^(gpt-image|chatgpt-image)/i.test(model.split("/").at(-1) ?? model);

async function editImage(send: typeof fetch, baseURL: string, key: string | undefined, request: DrawingRequest): Promise<{ bytes: Uint8Array; mediaType: string }> {
  const source = request.sourceImage!;
  const form = new FormData();
  form.set("model", request.model);
  form.set("prompt", request.prompt);
  form.set("n", "1");
  form.set("size", sizeOf(request.model, request.shape));
  if (!answersBase64(request.model)) form.set("response_format", "b64_json");
  if (request.transparentBackground) form.set("background", "transparent");
  form.set("image", fileOf(source.bytes, source.mediaType), `source.${extensionFor(source.mediaType)}`);
  if (request.mask) form.set("mask", fileOf(request.mask, "image/png"), "mask.png");
  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await send(`${baseURL}/images/edits`, { method: "POST", headers, body: form, signal: request.signal });
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    const body = await response.json().catch(() => ({})) as { error?: { message?: string } };
    const message = body.error?.message ?? `The image edit endpoint answered ${response.status}.`;
    if (response.status === 429) {
      const parsed = retryAfter ? Number(retryAfter) : Number.NaN;
      throw new ProviderFailure("rate_limited", message, {
        status: 429,
        ...(Number.isFinite(parsed) && parsed >= 0 ? { retryAfterMs: Math.round(parsed * 1000) } : {}),
      });
    }
    throw new ProviderFailure(response.status >= 400 && response.status < 500 ? "refused" : "failed", message);
  }
  const payload = await response.json() as { data?: { b64_json?: string }[] };
  const encoded = payload.data?.[0]?.b64_json;
  if (!encoded) throw new ProviderFailure("failed", "The provider answered without an edited image.");
  return { bytes: Uint8Array.from(Buffer.from(encoded, "base64")), mediaType: "image/png" };
}

export function drawingEngineFor(endpoint: Endpoint): DrawingEngine {
  const baseURL = trimmed(endpoint.address);
  return {
    async draw(request) {
      if (endpoint.family !== "openai" && endpoint.family !== "openai-compatible") {
        throw new ProviderFailure("refused", "This kind of connection offers no image generation the workspace can call: use an OpenAI or OpenAI-compatible one.");
      }
      try {
        if (request.sourceImage) return await editImage(endpoint.transport?.send ?? fetch, baseURL, endpoint.key, request);
        const model = endpoint.family === "openai"
          ? createOpenAI({ baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key ?? "" }).image(request.model)
          : createOpenAICompatible({ name: "connection", baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key }).imageModel(request.model);
        const answer = await generateImage({ model, prompt: request.prompt, n: 1, size: sizeOf(request.model, request.shape), maxRetries: 0, abortSignal: request.signal });
        return { bytes: answer.image.uint8Array, mediaType: answer.image.mediaType || "image/png" };
      } catch (error) {
        if (error instanceof ProviderFailure) throw error;
        throw failureOf(error, request.signal);
      }
    },
  };
}
