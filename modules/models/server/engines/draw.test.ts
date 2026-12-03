import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderFailure } from "../providers/index.ts";
import { drawingEngineFor, sizeOf } from "./draw.ts";

/* The engines that draw (draw.ts): the size asked of each family of models, and which connections can draw at all. */

test("a shape becomes the nearest size the model draws, through a relay's prefix", () => {
  assert.deepEqual(["square", "landscape", "portrait"].map((shape) => sizeOf("gpt-image-1", shape as "square")), ["1024x1024", "1536x1024", "1024x1536"]);
  assert.deepEqual(["square", "landscape", "portrait"].map((shape) => sizeOf("openai/dall-e-3", shape as "square")), ["1024x1024", "1792x1024", "1024x1792"]);
  assert.deepEqual(["landscape", "portrait"].map((shape) => sizeOf("dall-e-2", shape as "square")), ["1024x1024", "1024x1024"]);
  assert.equal(sizeOf("our-own-sdxl", "landscape"), "1536x1024");
});

test("a connection that speaks another protocol is refused before anything is sent", async () => {
  const signal = new AbortController().signal;
  for (const family of ["anthropic", "google", "deepl"] as const) {
    await assert.rejects(drawingEngineFor({ family, address: "http://127.0.0.1:9", key: "k" }).draw({ model: "m", prompt: "A lighthouse.", shape: "square", signal }),
      (error: unknown) => error instanceof ProviderFailure && error.kind === "refused" && /offers no image generation/.test(error.message));
  }
});
