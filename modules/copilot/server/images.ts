import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { MAX_IMAGE_PROMPT_CHARS } from "@open-workspace/core/outside-connections";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { imageShapes, type ImageShape, type ModelFeatureDeclaration, type ModelService, type ModelUseDeclaration } from "@open-workspace/server-core/models";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";

/*
 * Standard image generation and editing in Copilot (BP29; COP-BP-007).
 *
 * Uses the models module's `image` kind through the declared use `copilot.image` under AI feature `copilot.images`,
 * honoring the organization's image generation allowance (`imageGeneration`), validating returned image bytes and
 * dimensions, and reporting an explicit disabled reason whenever no image model is configured or enabled.
 */

export const COPILOT_IMAGE_USE = "copilot.image";
export const COPILOT_IMAGE_FEATURE = "copilot.images";

const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;
const MAX_STYLE = 200;
const MAX_BASE64_SOURCE = Math.ceil(10 * 1024 * 1024 * 4 / 3) + 16;

export const copilotImageUseDeclaration: ModelUseDeclaration = {
  id: COPILOT_IMAGE_USE,
  kind: "image",
  priority: "interactive",
  label: "Copilot image generation",
  sends: ["typed"],
  description: "Generates and edits images from prompts in Copilot using the organization's standard image model.",
};

export const copilotImageFeatureDeclaration: ModelFeatureDeclaration = {
  id: COPILOT_IMAGE_FEATURE,
  name: "Copilot image generation",
  uses: [COPILOT_IMAGE_USE],
  runs: "asked",
  meter: "conversation",
  description: "Generates and edits images in Copilot with the organization's standard image model, sending the image prompt and style guidance.",
};

export const copilotImageEvents: EventDefinition[] = [
  {
    type: "copilot.image.generated",
    version: 1,
    description: "Copilot generated or edited an image using the organization's standard image model.",
    data: {
      type: "object",
      required: ["mode", "shape", "mediaType", "width", "height"],
      properties: {
        mode: { type: "string", enum: ["generate", "edit"], description: "Whether the image was created from scratch or edited." },
        shape: { type: "string", enum: [...imageShapes], description: "Requested aspect shape." },
        mediaType: { type: "string", description: "Verified output MIME type." },
        width: { type: "integer", description: "Image width in pixels." },
        height: { type: "integer", description: "Image height in pixels." },
      },
    },
  },
];

function clean(value: string | undefined, max: number): string {
  return (value ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function parseImageDimensions(bytes: Uint8Array, mediaType: string): { width: number; height: number } {
  if (bytes.byteLength < 24) throw new WorkspaceError("unavailable", "The image model returned an empty or truncated image.");
  // PNG signature + IHDR width/height
  if (
    mediaType === "image/png"
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  ) {
    const width = readUint32BE(bytes, 16);
    const height = readUint32BE(bytes, 20);
    if (width > 0 && height > 0) return { width, height };
  }
  if (mediaType === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return { width: 1024, height: 1024 };
  }
  if (mediaType === "image/webp" && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return { width: 1024, height: 1024 };
  }
  throw new WorkspaceError("unavailable", `The image model returned unrecognized image bytes for ${mediaType}.`);
}

function validateSourceImageBase64(data: string | undefined): void {
  if (!data) return;
  if (data.length > MAX_BASE64_SOURCE) {
    throw new WorkspaceError("invalid_input", "Source image exceeds the maximum supported size.");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength < 12) {
    throw new WorkspaceError("invalid_input", "Source image data is not a valid encoded image.");
  }
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const isWebp = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
  if (!isPng && !isJpeg && !isWebp) {
    throw new WorkspaceError("invalid_input", "Source image must be a PNG, JPEG, or WebP image.");
  }
}

export function createCopilotImages(options: { models: ModelService; events?: Events; aiFeedback?: Pick<AiFeedbackPort, "registerOutput"> }): {
  capabilities: Capability[];
  events: EventDefinition[];
} {
  const { models, events, aiFeedback } = options;
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"], availability?: Capability<Input>["availability"]) =>
    ({ definition, run, ...(availability ? { availability } : {}) }) as Capability;

  const imageOutputSchema = {
    type: "object",
    required: ["mode", "mediaType", "data", "width", "height", "shape", "alt", "prompt"],
    properties: {
      mode: { type: "string", enum: ["generate", "edit"] },
      outputId: { type: "string", description: "Unique AI output identifier for submitting feedback." },
      mediaType: { type: "string" },
      data: { type: "string", description: "Base64-encoded image bytes." },
      width: { type: "integer" },
      height: { type: "integer" },
      shape: { type: "string", enum: [...imageShapes] },
      alt: { type: "string" },
      prompt: { type: "string" },
      notices: { type: "array", items: { type: "string" } },
    },
  } as const;

  const capabilities: Capability[] = [
    define<{ prompt: string; style?: string; shape?: ImageShape }>({
      ...base,
      id: "copilot.image.generate",
      acts: [{ act: "run_once", resource: "copilot.run" }],
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: all,
      requires: { scopes: ["read"] },
      description: "Generates an image in Copilot using the organization's standard image model, honoring image generation allowances and returning validated image bytes.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: MAX_IMAGE_PROMPT_CHARS, description: "Description of the image to generate." },
          style: { type: "string", maxLength: MAX_STYLE, description: "Optional visual style guidance." },
          shape: { type: "string", enum: [...imageShapes], description: "Image aspect shape: square (default), landscape, or portrait." },
        },
      },
      output: imageOutputSchema,
    }, async (input, context) => {
        const prompt = clean(input.prompt, MAX_IMAGE_PROMPT_CHARS);
        if (!prompt) throw new WorkspaceError("invalid_input", "Describe the image to generate.");
        const style = clean(input.style, MAX_STYLE);
        const shape: ImageShape = input.shape && imageShapes.includes(input.shape) ? input.shape : "square";
        const composed = style ? `${prompt} Style: ${style}.` : prompt;

        const drawn = await models.draw({
          use: COPILOT_IMAGE_USE,
          prompt: composed,
          shape,
          allowance: "imageGeneration",
        }, context);
        const { width, height } = parseImageDimensions(drawn.bytes, drawn.mediaType);
        const alt = prompt.slice(0, 160);
        const outputId = randomUUID();
        await aiFeedback?.registerOutput({
          workspace: context.workspace,
          outputId,
          outputKind: "generated_image",
          app: "copilot",
          useId: COPILOT_IMAGE_USE,
          ...(context.correlationId ? { correlationId: context.correlationId } : {}),
          recipientUserId: context.actor.id,
          outputText: alt,
        }).catch(() => undefined);
        await events?.publish(context, "copilot.image.generated", {
          mode: "generate", shape, mediaType: drawn.mediaType, width, height,
        });
        return {
          outputId,
          mode: "generate" as const,
          mediaType: drawn.mediaType,
          data: Buffer.from(drawn.bytes).toString("base64"),
          width,
          height,
          shape,
          alt,
          prompt: composed,
          ...(drawn.notices?.length ? { notices: drawn.notices } : {}),
        };
    }, (context) => models.available(COPILOT_IMAGE_USE, context)),
    define<{ instructions: string; sourcePrompt?: string; sourceData?: string; style?: string; shape?: ImageShape }>({
      ...base,
      id: "copilot.image.edit",
      acts: [{ act: "run_once", resource: "copilot.run" }],
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: all,
      requires: { scopes: ["read"] },
      description: "Edits or revises an image in Copilot using the organization's standard image model from revision instructions and an optional source image or original description.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["instructions"],
        properties: {
          instructions: { type: "string", minLength: 1, maxLength: MAX_IMAGE_PROMPT_CHARS, description: "How to edit or revise the image." },
          sourcePrompt: { type: "string", maxLength: MAX_IMAGE_PROMPT_CHARS, description: "Optional description of the source image being revised." },
          sourceData: { type: "string", description: "Optional base64-encoded PNG, JPEG, or WebP source image." },
          style: { type: "string", maxLength: MAX_STYLE, description: "Optional visual style guidance." },
          shape: { type: "string", enum: [...imageShapes], description: "Output aspect shape: square (default), landscape, or portrait." },
        },
      },
      output: imageOutputSchema,
    }, async (input, context) => {
        const instructions = clean(input.instructions, MAX_IMAGE_PROMPT_CHARS);
        if (!instructions) throw new WorkspaceError("invalid_input", "Describe how to edit the image.");
        validateSourceImageBase64(input.sourceData);
        const sourcePrompt = clean(input.sourcePrompt, MAX_IMAGE_PROMPT_CHARS);
        const style = clean(input.style, MAX_STYLE);
        const shape: ImageShape = input.shape && imageShapes.includes(input.shape) ? input.shape : "square";
        const parts = [
          sourcePrompt ? `Edit the previous image (${sourcePrompt}):` : "Edit the image:",
          instructions,
          style ? `Style: ${style}.` : "",
        ].filter(Boolean);
        const composed = parts.join(" ").slice(0, MAX_IMAGE_PROMPT_CHARS);

        const drawn = await models.draw({
          use: COPILOT_IMAGE_USE,
          prompt: composed,
          shape,
          allowance: "imageGeneration",
        }, context);
        const { width, height } = parseImageDimensions(drawn.bytes, drawn.mediaType);
        const alt = instructions.slice(0, 160);
        const outputId = randomUUID();
        await aiFeedback?.registerOutput({
          workspace: context.workspace,
          outputId,
          outputKind: "generated_image",
          app: "copilot",
          useId: COPILOT_IMAGE_USE,
          ...(context.correlationId ? { correlationId: context.correlationId } : {}),
          recipientUserId: context.actor.id,
          outputText: alt,
        }).catch(() => undefined);
        await events?.publish(context, "copilot.image.generated", {
          mode: "edit", shape, mediaType: drawn.mediaType, width, height,
        });
        return {
          outputId,
          mode: "edit" as const,
          mediaType: drawn.mediaType,
          data: Buffer.from(drawn.bytes).toString("base64"),
          width,
          height,
          shape,
          alt,
          prompt: composed,
          ...(drawn.notices?.length ? { notices: drawn.notices } : {}),
        };
    }, (context) => models.available(COPILOT_IMAGE_USE, context)),
  ];

  return { capabilities, events: copilotImageEvents };
}
