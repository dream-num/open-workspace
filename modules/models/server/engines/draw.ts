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
  signal: AbortSignal;
}

export interface DrawingEngine {
  /** One picture: a whole file in memory, with its media type. */
  draw(request: DrawingRequest): Promise<{ bytes: Uint8Array; mediaType: string }>;
}

const trimmed = (address: string) => address.replace(/\/+$/, "");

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

export function drawingEngineFor(endpoint: Endpoint): DrawingEngine {
  const baseURL = trimmed(endpoint.address);
  return {
    async draw(request) {
      if (endpoint.family !== "openai" && endpoint.family !== "openai-compatible") {
        throw new ProviderFailure("refused", "This kind of connection offers no image generation the workspace can call: use an OpenAI or OpenAI-compatible one.");
      }
      try {
        const model = endpoint.family === "openai"
          ? createOpenAI({ baseURL, apiKey: endpoint.key ?? "" }).image(request.model)
          : createOpenAICompatible({ name: "connection", baseURL, apiKey: endpoint.key }).imageModel(request.model);
        const answer = await generateImage({ model, prompt: request.prompt, n: 1, size: sizeOf(request.model, request.shape), maxRetries: 0, abortSignal: request.signal });
        return { bytes: answer.image.uint8Array, mediaType: answer.image.mediaType || "image/png" };
      } catch (error) {
        throw failureOf(error, request.signal);
      }
    },
  };
}
