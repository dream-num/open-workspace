import { createHash } from "node:crypto";
import { API } from "@open-workspace/core/api";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ConfigLayer, ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import {
  BRAND_IMAGE, BRAND_IMAGE_TYPES, BRAND_LINKS, BRAND_LINK_LABEL, BRAND_NAME, BRAND_STEPS, TEXT_CONTRAST, brandFields, brandFonts, brandKeys, brandLinkText, brandLinks,
  brandRamp, brandShapes, checkBrandColor, isBrandKey, ratioText, type BrandField, type BrandImageExtension, type BrandLink, type BrandRamp,
} from "@open-workspace/server-core/config/brand";
import type { ConfigReader, ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { BlobStorage } from "@open-workspace/server-core/storage";

/*
 * An organization's brand (U4; EXT-02, EXT-10): its name, logo and mark, its color, a font, the shape of corners and
 * the links it adds to the launcher. The brand is configuration (platform/server-core/src/config/brand.ts): each part
 * is a setting, resolved from the deployment to the organization, changed with the version it was read at, with its
 * history, and nothing here keeps a second copy. This module adds what settings alone do not give:
 * - the brand as the page applies it, for everyone in the organization (`admin.brand.get`), with the primary ramp
 *   worked out, so that the first script needs none of that arithmetic;
 * - a change of several parts at once, all or none (`admin.brand.update`), and a color measured before it is saved
 *   (`admin.brand.color.check`);
 * - the marks: an image is checked, kept through the workspace's storage under a key of the organization's, and
 *   referred to by its setting (`admin.brand.image.set`); it is served from the workspace's own address, to the
 *   organization's people, as the kind of image its bytes are and nothing a browser could run;
 * - the event `admin.brand.changed`, published in the transaction of whatever changes a brand setting, also when
 *   that is `admin.setting.change`.
 */

/** Where the workspace serves an organization's brand images from, to the people signed in to it. */
export const BRAND_IMAGES = `${API}/brand/images`;
/** The area of the workspace's storage the images are kept in. */
export const BRAND_AREA = "brand";

export type BrandSlot = "logo" | "mark";
export interface BrandPicture { url: string; type: string }
/** The brand in effect for an organization, as a page applies it. */
export interface Brand {
  name: string | null;
  logo: BrandPicture | null;
  mark: BrandPicture | null;
  color: string | null;
  ramp: BrandRamp | null;
  font: (typeof brandFonts)[number];
  shape: (typeof brandShapes)[number];
  navigation: BrandLink[];
}
/** One part of the brand as its administrators see it. */
interface BrandPart { value: ConfigValue | null; source: ConfigLayer; own: ConfigValue | null; version: number; changedBy?: string; changedAt?: number }
export interface BrandSettings {
  brand: Brand;
  parts: Record<BrandField, BrandPart>;
  limits: { imageKilobytes: number; imageWidth: number; imageHeight: number; links: number; linkLabel: number; name: number };
}

export const brandChanged: EventDefinition = {
  type: "admin.brand.changed", version: 1,
  description: "An organization's brand changed: its name, logo, mark, color, font, corner shape, navigation links or the limits of its images. The event names the parts and their new versions, and admin.brand.get reads the brand.",
  data: {
    type: "object", required: ["parts", "versions"], additionalProperties: false,
    properties: {
      parts: { type: "array", items: { type: "string" }, description: "The parts that changed: name, logo, mark, color, font, shape, navigation, imageKilobytes, imageWidth or imageHeight." },
      versions: { type: "object", additionalProperties: { type: "integer" }, description: "The organization's version of each changed part afterwards, which the next change of it names." },
    },
  },
};

const color: JsonSchema = { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "A color as #rrggbb." };
const rampSchema: JsonSchema = {
  type: "object", description: "The primary ramp the color gives, each step as #rrggbb: the color itself at 600, lighter steps below it and darker ones above.",
  required: BRAND_STEPS.map(String), properties: Object.fromEntries(BRAND_STEPS.map((step) => [step, { type: "string" }])),
};
const picture: JsonSchema = {
  anyOf: [{ type: "null" }, {
    type: "object", required: ["url", "type"],
    properties: { url: { type: "string", description: "Its address, relative to the workspace's own, for someone signed in to the organization." }, type: { type: "string", description: "image/png, image/jpeg, image/gif or image/webp." } },
  }],
};
const link: JsonSchema = {
  type: "object", required: ["label", "href"], additionalProperties: false,
  properties: {
    label: { type: "string", minLength: 1, maxLength: BRAND_LINK_LABEL },
    href: { type: "string", description: "A page of the workspace, as #/files, or an https address." },
  },
};
const brandSchema: JsonSchema = {
  type: "object", required: ["name", "logo", "mark", "color", "ramp", "font", "shape", "navigation"],
  properties: {
    name: { type: ["string", "null"], description: "The organization's name as the workspace shows it; null when none is set." },
    logo: { ...picture, description: "The logo shown in every header; null when there is none." },
    mark: { ...picture, description: "The small mark shown where the logo does not fit; null when there is none." },
    color: { anyOf: [{ type: "null" }, color], description: "The brand color; null when the interface keeps its own." },
    ramp: { anyOf: [{ type: "null" }, rampSchema] },
    font: { enum: [...brandFonts] }, shape: { enum: [...brandShapes] },
    navigation: { type: "array", items: link, description: "The links the organization adds to the apps launcher, in order." },
  },
};
const part: JsonSchema = {
  type: "object", required: ["value", "source", "own", "version"],
  properties: {
    value: { description: "The value in effect; null when there is none." }, source: { type: "string", description: "Where it comes from: default, file, environment or organization." },
    own: { description: "What the organization keeps of its own; null when it inherits." },
    version: { type: "integer", description: "The version a change of this part names as expectedVersion: 0 when the organization keeps nothing of its own." },
    changedBy: { type: "string" }, changedAt: { type: "number" },
  },
};
const settingsSchema: JsonSchema = {
  type: "object", required: ["brand", "parts", "limits"],
  properties: {
    brand: brandSchema,
    parts: { type: "object", required: [...brandFields], properties: Object.fromEntries(brandFields.map((field) => [field, part])) },
    limits: {
      type: "object", required: ["imageKilobytes", "imageWidth", "imageHeight", "links", "linkLabel", "name"],
      properties: {
        imageKilobytes: { type: "integer" }, imageWidth: { type: "integer" }, imageHeight: { type: "integer" },
        links: { type: "integer" }, linkLabel: { type: "integer" }, name: { type: "integer" },
      },
    },
  },
};
const checkSchema: JsonSchema = {
  type: "object", required: ["color", "readable", "onTint", "underWhite", "needed", "ramp"],
  properties: {
    color, readable: { type: "boolean", description: "Whether the color may be a brand's: both contrasts reach what text needs." },
    onTint: { type: "number", description: "The contrast of the color as text on step 100 of its ramp, 1 to 21." },
    underWhite: { type: "number", description: "The contrast of white text on the color, 1 to 21." },
    needed: { type: "number", description: "The contrast text needs: 4.5 (WCAG 2.2, 1.4.3)." },
    nearest: { ...color, description: "The nearest shade of the color that can be read, when it cannot itself." },
    ramp: rampSchema,
  },
};
const expectedVersion = { type: "integer", minimum: 0, description: "The organization's version of this part when it was read (admin.brand.settings.get): 0 when it kept nothing of its own." };
const changeOf = (value: JsonSchema): JsonSchema => ({
  type: "object", required: ["expectedVersion"], additionalProperties: false,
  properties: { value: { anyOf: [{ type: "null" }, value], description: "The new value; null or left out, the organization's own value is removed and the part inherits again." }, expectedVersion },
});

const base = { version: 1, module: "admin", execution: "inline", openWorld: false } as const;
const everyone = { ...base, kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] } } as const;
const administration = { ...base, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true } as const;
const command = { ...administration, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;
const noInput = { type: "object" as const, properties: {}, additionalProperties: false };

const definitions = {
  get: {
    ...everyone, id: "admin.brand.get", acts: [{ act: "read", resource: "admin.brand" }],
    description: "The brand of the caller's organization as the workspace shows it: its name, its logo and mark as images served from the workspace's own address, its color with the primary ramp worked out from it, its font, its corner shape and the links it adds to the apps launcher. A part that is not set is null or its default. For everyone in the organization.",
    input: noInput, output: brandSchema,
  },
  check: {
    ...everyone, id: "admin.brand.color.check", acts: [{ act: "read", resource: "admin.brand" }],
    description: "Measures a color as a brand color would be measured, without keeping anything: its contrast as text on its own light tint and under white text, whether both reach 4.5 to 1, the ramp it would give, and the nearest shade that can be read when it cannot. admin.brand.update refuses a color this calls unreadable.",
    input: { type: "object", required: ["color"], additionalProperties: false, properties: { color } }, output: checkSchema,
  },
  settings: {
    ...administration, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "admin.brand.settings.get",
    acts: [{ act: "read", resource: "admin.brand" }],
    description: "The brand as the organization's administrators set it: the brand in effect, and for each part its value, where it comes from, what the organization keeps of its own and the version a change names, with the limits images, links and the name are held to. For the organization's owners and administrators.",
    input: noInput, output: settingsSchema,
  },
  update: {
    ...command, id: "admin.brand.update", acts: [{ act: "edit", resource: "admin.brand", reaches: ["people"] }],
    description: "Changes parts of the organization's brand together, all or none: its name, color, font, corner shape and navigation links, each from the version it was read at, and removes its logo or mark. A color text cannot be read in is refused with the contrast measured and the nearest shade that can. Answers with the brand's settings afterwards and publishes admin.brand.changed. For the organization's owners and administrators.",
    input: {
      type: "object", required: ["changes"], additionalProperties: false,
      properties: {
        changes: {
          type: "object", additionalProperties: false, minProperties: 1,
          description: "The parts to change. A part left out stays as it is.",
          properties: {
            name: changeOf({ type: "string", minLength: 1, maxLength: BRAND_NAME }), color: changeOf(color),
            font: changeOf({ enum: [...brandFonts] }), shape: changeOf({ enum: [...brandShapes] }),
            navigation: changeOf({ type: "array", maxItems: BRAND_LINKS, items: link }),
            logo: { type: "object", required: ["expectedVersion"], additionalProperties: false, description: "Removes the logo. admin.brand.image.set sets one.", properties: { expectedVersion } },
            mark: { type: "object", required: ["expectedVersion"], additionalProperties: false, description: "Removes the mark. admin.brand.image.set sets one.", properties: { expectedVersion } },
          },
        },
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the brand was read; a change made after switching organization is refused." },
      },
    },
    output: settingsSchema,
  },
  image: {
    ...command, id: "admin.brand.image.set", acts: [{ act: "edit", resource: "admin.brand", reaches: ["people"] }],
    description: "Sets the organization's logo or its small mark from an image sent in base64: a PNG, JPEG, GIF or WebP picture, told by its bytes and never by its name, within the organization's limits of size and of width and height. SVG is refused, since it can carry scripts. The workspace keeps the image itself and serves it from its own address. Answers with the brand's settings afterwards and publishes admin.brand.changed. For the organization's owners and administrators.",
    input: {
      type: "object", required: ["slot", "content", "expectedVersion"], additionalProperties: false,
      properties: {
        slot: { enum: ["logo", "mark"], description: "logo is shown in every header; mark where the logo does not fit." },
        content: { type: "string", description: "The image's bytes in base64." }, expectedVersion,
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the brand was read." },
      },
    },
    output: settingsSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

/** The kind of image the bytes are and how large it is drawn, by what the bytes themselves say. */
export function imageFacts(bytes: Buffer): { extension: BrandImageExtension; width: number; height: number } | undefined {
  const text = (from: number, to: number) => bytes.subarray(from, to).toString("latin1");
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && text(12, 16) === "IHDR") {
    return { extension: "png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 10 && (text(0, 6) === "GIF87a" || text(0, 6) === "GIF89a")) return { extension: "gif", width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (bytes.length >= 30 && text(0, 4) === "RIFF" && text(8, 12) === "WEBP") {
    const kind = text(12, 16);
    if (kind === "VP8 ") return { extension: "webp", width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") {
      const bits = bytes.readUInt32LE(21);
      return { extension: "webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8X") return { extension: "webp", width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    return undefined;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // A JPEG's size is in its frame header, after whatever segments come first.
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return undefined;
      const marker = bytes[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { extension: "jpg", width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return undefined;
}

export interface BrandOptions {
  configuration: ConfigurationService;
  events?: Events;
  /** Where the images are kept. Without it a brand has no logo and no mark. */
  blobs?: BlobStorage;
  now?(): number;
}

/** How long an image nothing refers to is left alone: long enough for the change that will refer to it to commit. */
const UNREFERRED_GRACE = 60_000;

export function brandService(options: BrandOptions) {
  const { configuration, events, blobs } = options;
  const now = options.now ?? Date.now;
  /** The organization's own part of every key, so that a reference never reaches another organization's image. */
  const prefix = (workspace: string) => createHash("sha256").update(workspace).digest("hex").slice(0, 24);
  const keyOf = (workspace: string, reference: string) => `${prefix(workspace)}-${reference}`;
  const at = (workspace: string) => ({ organization: workspace });

  const pictureOf = async (workspace: string, reference: ConfigValue | undefined): Promise<BrandPicture | null> => {
    const found = typeof reference === "string" ? BRAND_IMAGE.exec(reference) : null;
    if (!found || !blobs || !await blobs.stat(keyOf(workspace, found[0]))) return null;
    return { url: `${BRAND_IMAGES}/${found[0]}`, type: BRAND_IMAGE_TYPES[found[2] as BrandImageExtension] };
  };

  async function read(workspace: string, reader: ConfigReader = configuration): Promise<Brand> {
    const value = async (field: BrandField) => (await reader.resolve(brandKeys[field], at(workspace))).value;
    const [name, logo, mark, own, font, shape, navigation] = await Promise.all(brandFields.map(value));
    // A color kept before the rule changed is shown only while it still passes.
    const checked = typeof own === "string" ? checkBrandColor(own) : undefined;
    return {
      name: typeof name === "string" ? name : null, logo: await pictureOf(workspace, logo), mark: await pictureOf(workspace, mark),
      color: checked?.readable ? checked.color : null, ramp: checked?.readable ? checked.ramp : null,
      font: (font ?? "default") as Brand["font"], shape: (shape ?? "default") as Brand["shape"], navigation: brandLinks(navigation),
    };
  }

  async function settings(workspace: string): Promise<BrandSettings> {
    const reader = await configuration.snapshot(at(workspace));
    const parts = Object.fromEntries(await Promise.all(brandFields.map(async (field) => {
      const effective = await reader.resolve(brandKeys[field], at(workspace));
      const own = await reader.stored(brandKeys[field], "organization", at(workspace));
      const shown = (value: ConfigValue | undefined) => field === "navigation" && value !== undefined ? brandLinks(value) as unknown as ConfigValue : value ?? null;
      return [field, {
        value: shown(effective.value), source: effective.source, own: shown(own.value), version: own.version,
        ...(own.changedBy ? { changedBy: own.changedBy } : {}), ...(own.changedAt ? { changedAt: own.changedAt } : {}),
      } satisfies BrandPart];
    }))) as Record<BrandField, BrandPart>;
    const limit = async (key: string) => Number((await reader.resolve(key, at(workspace))).value);
    return {
      brand: await read(workspace, reader), parts,
      limits: {
        imageKilobytes: await limit(brandKeys.imageKilobytes), imageWidth: await limit(brandKeys.imageWidth), imageHeight: await limit(brandKeys.imageHeight),
        links: BRAND_LINKS, linkLabel: BRAND_LINK_LABEL, name: BRAND_NAME,
      },
    };
  }

  /** Removes the organization's images that nothing refers to any more. A failure leaves them for the next time. */
  async function sweep(workspace: string) {
    if (!blobs) return;
    try {
      const kept = new Set<string>();
      for (const slot of ["logo", "mark"] as const) {
        const reference = await configuration.value<string>(brandKeys[slot], at(workspace));
        if (reference) kept.add(keyOf(workspace, reference));
      }
      const own = `${prefix(workspace)}-`;
      for await (const blob of blobs.list()) {
        if (blob.key.startsWith(own) && !kept.has(blob.key) && now() - blob.modifiedAt > UNREFERRED_GRACE) await blobs.remove(blob.key);
      }
    } catch { /* what is left is removed after the next change */ }
  }

  const administering = (context: ExecutionContext, expectedWorkspace?: string) => {
    if (!context.scopes.includes("admin") && !administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators set its brand.");
    if (expectedWorkspace !== undefined && expectedWorkspace !== context.workspace) throw new WorkspaceError("conflict", "The active organization changed. Reload the page before saving the brand.");
  };

  // Whatever changes a brand setting, this capability or admin.setting.change, a reference must be to an image the
  // organization has, and the change is told in its own transaction.
  configuration.onChange("workspace.brand", async (scope, place, changes, _reader, context) => {
    if (scope !== "organization" || !place.organization) return;
    for (const { key, state } of changes) {
      if (key !== brandKeys.logo && key !== brandKeys.mark) continue;
      if (typeof state.value === "string" && !(blobs && await blobs.stat(keyOf(place.organization, state.value)))) {
        throw new WorkspaceError("invalid_input", "The workspace keeps no such image for this organization. Send the image with admin.brand.image.set, which writes its reference.");
      }
    }
    if (!context || !events) return;
    const names = changes.filter(({ key }) => isBrandKey(key)).map(({ key, state }) => [key.slice("workspace.brand.".length), state.version] as const);
    await events.publish(context, brandChanged.type, { parts: names.map(([name]) => name), versions: Object.fromEntries(names) });
  });

  type Change = { value?: unknown; expectedVersion: number };
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const capabilities: Capability[] = [
    capability<Record<string, never>>(definitions.get, (_input, context) => read(context.workspace)),
    capability<{ color: string }>(definitions.check, ({ color: asked }) => {
      const { color: checked, ramp, readable, onTint, underWhite, nearest } = checkBrandColor(asked);
      // Ratios as they are shown, cut and never rounded up to a pass.
      return { color: checked, readable, onTint: Number(ratioText(onTint)), underWhite: Number(ratioText(underWhite)), needed: TEXT_CONTRAST, ...(nearest ? { nearest } : {}), ramp };
    }),
    capability<Record<string, never>>(definitions.settings, (_input, context) => {
      administering(context);
      return settings(context.workspace);
    }),
    capability<{ changes: Partial<Record<BrandField, Change>>; expectedWorkspace?: string }>(definitions.update, async ({ changes, expectedWorkspace }, context) => {
      administering(context, expectedWorkspace);
      const requests = brandFields.flatMap((field) => {
        const change = changes[field];
        if (!change) return [];
        // The marks are set by sending an image; here they are only removed.
        const asked = field === "logo" || field === "mark" || change.value === null ? undefined : change.value;
        const value = field === "navigation" && Array.isArray(asked) ? (asked as BrandLink[]).map(brandLinkText) : asked;
        return [{ key: brandKeys[field], value, expectedVersion: change.expectedVersion, actor: context.actor.id }];
      });
      if (!requests.length) throw new WorkspaceError("invalid_input", "Name the parts of the brand to change.");
      await configuration.changeMany("organization", at(context.workspace), requests, context);
      if (changes.logo || changes.mark) await sweep(context.workspace);
      return settings(context.workspace);
    }),
    capability<{ slot: BrandSlot; content: string; expectedVersion: number; expectedWorkspace?: string }>(definitions.image, async ({ slot, content, expectedVersion: expected, expectedWorkspace }, context) => {
      administering(context, expectedWorkspace);
      if (!blobs) throw new WorkspaceError("not_configured", "This server keeps no files, so a brand has no images here.");
      if (!content || !/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(content)) throw new WorkspaceError("invalid_input", "The image's content is its bytes in base64.");
      const place = at(context.workspace);
      const limit = async (key: string) => Number(await configuration.value<number>(key, place));
      const [kilobytes, width, height] = await Promise.all([limit(brandKeys.imageKilobytes), limit(brandKeys.imageWidth), limit(brandKeys.imageHeight)]);
      // Base64 is a third longer than its bytes: what is far beyond the limit is not decoded at all.
      if (content.length > kilobytes * 2048 + 1024) throw new WorkspaceError("invalid_input", `A brand image is at most ${kilobytes} KB here, and this one is larger.`);
      const bytes = Buffer.from(content, "base64");
      const facts = imageFacts(bytes);
      if (!facts) throw new WorkspaceError("invalid_input", "A brand image is a PNG, JPEG, GIF or WebP picture. SVG is not taken: it can carry scripts.");
      if (bytes.length > kilobytes * 1024) throw new WorkspaceError("invalid_input", `A brand image is at most ${kilobytes} KB here, and this one is ${Math.ceil(bytes.length / 1024)} KB.`);
      if (!facts.width || !facts.height || facts.width > width || facts.height > height) {
        throw new WorkspaceError("invalid_input", `A brand image is at most ${width} by ${height} pixels here, and this one is ${facts.width} by ${facts.height}.`);
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const reference = `${sha256}.${facts.extension}`;
      const key = keyOf(context.workspace, reference);
      // A key is written once: the same picture sent again is already there.
      if (!await blobs.stat(key)) {
        const pending = await blobs.begin(key);
        try {
          await pending.write([bytes], { final: true });
          await pending.commit({ size: bytes.length, sha256 });
        } catch (error) {
          await pending.abort().catch(() => undefined);
          throw error;
        }
      }
      try {
        await configuration.change(brandKeys[slot], "organization", place, { value: reference, expectedVersion: expected, actor: context.actor.id }, context);
      } finally {
        await sweep(context.workspace);
      }
      return settings(context.workspace);
    }),
  ];

  /** The route that serves an organization's own images to its people, as images and as nothing else. */
  function serve(context: Pick<ServerContext, "app" | "allow">) {
    context.app.get<{ Params: { name: string } }>(`${BRAND_IMAGES}/:name`, {
      preHandler: context.allow("read"),
      schema: {
        summary: "An image of the organization's brand", tags: ["admin"],
        params: { type: "object", required: ["name"], properties: { name: { type: "string", pattern: BRAND_IMAGE.source } } },
      },
    }, async (request, reply) => {
      const workspace = request.principal?.workspace?.id;
      const found = BRAND_IMAGE.exec(request.params.name);
      const key = workspace && found ? keyOf(workspace, found[0]) : undefined;
      const stored = key && blobs ? await blobs.stat(key) : undefined;
      if (!key || !found || !stored || !blobs) return reply.code(404).send({ code: "not_found", message: "This organization has no such brand image." });
      return reply
        .type(BRAND_IMAGE_TYPES[found[2] as BrandImageExtension])
        .header("Content-Length", stored.size)
        // The bytes are what their name says, so they are kept as long as a browser likes; a new image has a new name.
        .header("Cache-Control", "private, max-age=31536000, immutable")
        // An image and nothing else: never guessed to be a page, never run, never drawn into another site's page.
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .header("Content-Disposition", "inline")
        .send(await blobs.read(key));
    });
  }

  return { capabilities, read, settings, serve };
}
