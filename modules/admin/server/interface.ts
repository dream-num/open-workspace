import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ConfigLayer } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  INTERFACE_PACK_ID_PATTERN,
  interfaceThemeModes,
  parseInterfaceLayoutPreferences,
  sanitizePackLayout,
  type EffectiveInterface,
  type InstalledInterfaceMeta,
  type InterfaceLayoutPreferences,
  type InterfacePackLayout,
  type InterfaceThemeMode,
} from "@open-workspace/core/interface";
import { administers } from "@open-workspace/core/organization";
import { platformSteps, type SetupStepDeclaration } from "@open-workspace/core/setup";
import type { Capability } from "@open-workspace/server-core/capabilities";
import {
  interfaceKeys,
  isInterfaceKey,
  resolveEffectiveInterface,
  resolveInstalledPack,
  resolvePackPalette,
} from "@open-workspace/server-core/config/interface";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";

/*
 * Organization interface pack & personal appearance capabilities (U8-3; decision 0107, EXT-01, EXT-10):
 *   - `admin.interface.get`: readable by all members of the organization on every channel; returns the effective
 *     pack/palette, organization settings & versions, and the deployment's installed packs.
 *   - `admin.interface.update`: organization owners and administrators; validates the chosen pack against the
 *     deployment's installed packs (AC3), validates the default palette against that pack, updates organization
 *     settings atomically (including optional palette lock), and publishes `admin.interface.changed` with
 *     `subject: context.workspace` so active non-guest members receive a reload banner over the live channel (AC9).
 *   - `account.appearance.get` & `account.appearance.update`: every authenticated member reads/writes their personal
 *     `workspace.interface.theme` (`system | light | dark`) and unlocked `workspace.interface.palette` across HTTP,
 *     MCP, CLI, and Flows, publishing `account.appearance.changed`.
 */

export const ADMIN_INTERFACE_RESOURCE = "admin.interface";

/** First-run setup step offered automatically when two or more interface packs are installed. */
export const interfaceSetupStep: SetupStepDeclaration = {
  id: platformSteps.interface,
  order: 37,
  scope: "organization",
  title: "Choose your workspace layout",
  description: "Pick how your workspace looks and navigates — Google Workspace or Slack — and choose a default color palette. You can switch anytime in Admin.",
  capabilities: ["admin.interface.get", "admin.interface.update"],
};

export interface InterfacePartState {
  value: string;
  source: ConfigLayer;
  own: string | null;
  version: number;
  locked?: string | null;
  changedBy?: string;
  changedAt?: number;
}

export interface AdminInterfaceView {
  effective: EffectiveInterface;
  parts: {
    pack: InterfacePartState;
    palette: InterfacePartState;
  };
  installed: readonly InstalledInterfaceMeta[];
}

export interface AccountAppearanceView {
  pack: string;
  theme: InterfaceThemeMode;
  palette: string;
  paletteLocked: boolean;
  palettes: InstalledInterfaceMeta["palettes"];
  layout?: InterfacePackLayout;
  layouts: InterfaceLayoutPreferences;
  versions: { theme: number; palette: number; layout: number };
}

export const interfaceChanged: EventDefinition = {
  type: "admin.interface.changed",
  version: 1,
  resource: ADMIN_INTERFACE_RESOURCE,
  description: "An organization's interface pack or default color palette changed. Active members reload to wear a new layout pack; palette changes apply immediately.",
  data: {
    type: "object",
    required: ["pack", "palette", "parts"],
    additionalProperties: false,
    properties: {
      pack: { type: "string", description: "The organization's effective interface pack id after the change." },
      palette: { type: "string", description: "The organization's effective default palette id after the change." },
      paletteLocked: { type: "boolean", description: "Whether the organization locked the palette so members cannot override it." },
      parts: { type: "array", items: { type: "string" }, description: "Which settings changed: pack and/or palette." },
    },
  },
};

export const appearanceChanged: EventDefinition = {
  type: "admin.appearance.changed",
  version: 1,
  description: "A person changed their personal appearance theme (system, light, or dark) or unlocked color palette.",
  data: {
    type: "object",
    required: ["userId", "theme", "palette"],
    additionalProperties: false,
    properties: {
      userId: { type: "string", description: "The account id whose personal appearance changed." },
      theme: { enum: [...interfaceThemeModes], description: "The person's chosen theme mode." },
      palette: { type: "string", description: "The person's effective color palette id." },
    },
  },
};

const paletteMetaSchema: JsonSchema = {
  type: "object",
  required: ["id", "label", "swatch"],
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    swatch: { type: "string" },
    darkSwatch: { type: "string" },
  },
};

const installedMetaSchema: JsonSchema = {
  type: "object",
  required: ["id", "name", "description", "defaultPalette", "palettes", "themeColor"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    translations: { type: "object", description: "Optional localized names and descriptions." },
    defaultPalette: { type: "string" },
    palettes: { type: "array", items: paletteMetaSchema },
    themeColor: {
      type: "object",
      required: ["light", "dark"],
      properties: { light: { type: "string" }, dark: { type: "string" } },
    },
  },
};

const packLayoutSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    pinnedApps: { type: "array", items: { type: "string" }, description: "App ids explicitly pinned to this pack's navigation rail." },
    hiddenApps: { type: "array", items: { type: "string" }, description: "Default rail app ids explicitly unpinned by this person." },
  },
};

const effectiveSchema: JsonSchema = {
  type: "object",
  required: ["pack", "theme", "palette"],
  properties: {
    pack: { type: "string", description: "Effective interface pack id." },
    theme: { enum: [...interfaceThemeModes], description: "Effective personal theme mode." },
    palette: { type: "string", description: "Effective color palette id." },
    paletteLocked: { type: "boolean", description: "True when an organization lock prevents member palette overrides." },
    layout: { ...packLayoutSchema, description: "Optional personal layout overrides for the active interface pack." },
  },
};

const partSchema: JsonSchema = {
  type: "object",
  required: ["value", "source", "own", "version"],
  properties: {
    value: { type: "string" },
    source: { type: "string" },
    own: { type: ["string", "null"] },
    version: { type: "integer" },
    locked: { type: ["string", "null"] },
    changedBy: { type: "string" },
    changedAt: { type: "number" },
  },
};

const adminViewSchema: JsonSchema = {
  type: "object",
  required: ["effective", "parts", "installed"],
  properties: {
    effective: effectiveSchema,
    parts: {
      type: "object",
      required: ["pack", "palette"],
      properties: { pack: partSchema, palette: partSchema },
    },
    installed: { type: "array", items: installedMetaSchema },
  },
};

const appearanceViewSchema: JsonSchema = {
  type: "object",
  required: ["pack", "theme", "palette", "paletteLocked", "palettes", "layouts", "versions"],
  properties: {
    pack: { type: "string", description: "Active organization's interface pack id." },
    theme: { enum: [...interfaceThemeModes], description: "Personal theme mode: system, light, or dark." },
    palette: { type: "string", description: "Effective color palette id for this person." },
    paletteLocked: { type: "boolean", description: "Whether the organization locked the color palette." },
    palettes: { type: "array", items: paletteMetaSchema, description: "Color palettes offered by the active pack." },
    layout: { ...packLayoutSchema, description: "Personal layout overrides for the active interface pack, when customized." },
    layouts: { type: "object", description: "All stored per-pack personal layout overrides keyed by interface pack id." },
    versions: {
      type: "object",
      required: ["theme", "palette", "layout"],
      properties: { theme: { type: "integer" }, palette: { type: "integer" }, layout: { type: "integer" } },
    },
  },
};

const noInput = { type: "object" as const, properties: {}, additionalProperties: false };
const expectedVersion: JsonSchema = { type: "integer", minimum: 0, description: "Version previously read from admin.interface.get (0 when not yet set at organization scope)." };

const base = { version: 1, module: "admin", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;

const definitions = {
  adminGet: {
    ...base,
    id: "admin.interface.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    channels: [...allChannels],
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_INTERFACE_RESOURCE }],
    description: "Returns the caller's organization interface pack, default color palette, palette lock state, setting versions, and the list of interface packs installed in this deployment. Readable by every member of the organization.",
    input: noInput,
    output: adminViewSchema,
  } satisfies CapabilityDefinition,
  adminUpdate: {
    ...base,
    id: "admin.interface.update",
    kind: "command",
    effect: "write",
    idempotent: false,
    administrative: true,
    channels: ["http", "cli"],
    leftOut: administrationLeftOut,
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: ADMIN_INTERFACE_RESOURCE, reaches: ["people"] }],
    description: "Updates the organization's interface pack and/or default color palette (including optional member lock) atomically from their expected versions. Refuses packs not installed in this deployment and palettes not offered by the chosen pack. Publishes admin.interface.changed to active members. For organization owners and administrators.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        pack: {
          type: "object",
          required: ["expectedVersion"],
          additionalProperties: false,
          description: "Change the organization's layout pack; omit value or pass null to inherit the deployment default.",
          properties: {
            value: { type: ["string", "null"], description: "Installed pack id, or null to inherit." },
            expectedVersion,
          },
        },
        palette: {
          type: "object",
          required: ["expectedVersion"],
          additionalProperties: false,
          description: "Change the organization's default color palette and/or member lock.",
          properties: {
            value: { type: ["string", "null"], description: "Palette id offered by the active pack, or null to inherit." },
            lock: { type: ["string", "null"], description: "Non-empty reason locks palette for members; null lifts the lock; omit to keep." },
            expectedVersion,
          },
        },
        expectedWorkspace: { type: "string", description: "Optional organization id check to prevent cross-organization saves." },
      },
    },
    output: adminViewSchema,
  } satisfies CapabilityDefinition,
  appearanceGet: {
    ...base,
    id: "admin.appearance.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    channels: [...allChannels],
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.account" }],
    description: "Returns the caller's personal appearance preferences: theme mode (system, light, or dark), effective color palette, whether the organization locked the palette, available palettes for the active interface pack, and setting versions.",
    input: noInput,
    output: appearanceViewSchema,
  } satisfies CapabilityDefinition,
  appearanceUpdate: {
    ...base,
    id: "admin.appearance.update",
    kind: "command",
    effect: "write",
    idempotent: false,
    channels: [...allChannels],
    requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "identity.account" }],
    description: "Updates the caller's personal appearance and layout preferences (theme mode, unlocked color palette, and/or per-pack pinned/hidden navigation apps). Refuses palette overrides when the organization has locked the palette. Publishes admin.appearance.changed.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        theme: { enum: [...interfaceThemeModes], description: "Preferred color scheme: system, light, or dark." },
        palette: { type: ["string", "null"], description: "Preferred palette id offered by the active pack, or null to inherit the organization default." },
        layout: {
          type: ["object", "null"],
          additionalProperties: false,
          description: "Per-pack personal layout overrides (pinnedApps / hiddenApps), or null to reset the active pack back to its default layout.",
          properties: {
            pack: { type: "string", description: "Target interface pack id; defaults to the active organization's pack." },
            pinnedApps: { type: "array", items: { type: "string" }, description: "App ids pinned to the pack's navigation rail." },
            hiddenApps: { type: "array", items: { type: "string" }, description: "Default rail app ids hidden from the rail." },
          },
        },
      },
    },
    output: appearanceViewSchema,
  } satisfies CapabilityDefinition,
};

export interface InterfaceServiceOptions {
  configuration: ConfigurationService;
  installed: readonly InstalledInterfaceMeta[];
  events?: Events;
  onChanged?: (context: ExecutionContext) => Promise<void>;
}

export function interfaceService(options: InterfaceServiceOptions) {
  const { configuration, installed, events } = options;

  const ensureInstalledPack = (packId: string): InstalledInterfaceMeta => {
    const found = installed.find((entry) => entry.id === packId);
    if (!found) {
      const available = installed.map((entry) => entry.id).join(", ");
      throw new WorkspaceError(
        "invalid_input",
        `Interface pack "${packId}" is not installed in this deployment.${available ? ` Installed packs: ${available}.` : ""}`,
      );
    }
    return found;
  };

  const ensureValidPalette = (paletteId: string, pack: InstalledInterfaceMeta | undefined) => {
    if (!pack) return;
    if (!pack.palettes.some((entry) => entry.id === paletteId)) {
      const available = pack.palettes.map((entry) => entry.id).join(", ");
      throw new WorkspaceError(
        "invalid_input",
        `Palette "${paletteId}" is not offered by interface pack "${pack.id}".${available ? ` Available palettes: ${available}.` : ""}`,
      );
    }
  };

  async function readAdminView(workspace: string, userId?: string): Promise<AdminInterfaceView> {
    const at = { organization: workspace, ...(userId ? { user: userId } : {}) };
    const orgAt = { organization: workspace };
    const reader = await configuration.snapshot(at);
    const [effective, packEff, packOwn, palEff, palOwn] = await Promise.all([
      resolveEffectiveInterface(reader, installed, at),
      reader.resolve(interfaceKeys.pack, orgAt),
      reader.stored(interfaceKeys.pack, "organization", orgAt),
      reader.resolve(interfaceKeys.palette, orgAt),
      reader.stored(interfaceKeys.palette, "organization", orgAt),
    ]);
    const packMeta = resolveInstalledPack(typeof packEff.value === "string" ? packEff.value : undefined, installed);
    const resolvedPack = packMeta?.id ?? effective.pack;
    const resolvedOrgPalette = resolvePackPalette(typeof palEff.value === "string" ? palEff.value : undefined, packMeta);
    return {
      effective,
      parts: {
        pack: {
          value: resolvedPack,
          source: packEff.source,
          own: typeof packOwn.value === "string" ? packOwn.value : null,
          version: packOwn.version,
          ...(packOwn.changedBy ? { changedBy: packOwn.changedBy } : {}),
          ...(packOwn.changedAt ? { changedAt: packOwn.changedAt } : {}),
        },
        palette: {
          value: resolvedOrgPalette,
          source: palEff.source,
          own: typeof palOwn.value === "string" ? palOwn.value : null,
          version: palOwn.version,
          locked: palOwn.lock ?? null,
          ...(palOwn.changedBy ? { changedBy: palOwn.changedBy } : {}),
          ...(palOwn.changedAt ? { changedAt: palOwn.changedAt } : {}),
        },
      },
      installed,
    };
  }

  async function readAppearanceView(workspace: string, userId: string): Promise<AccountAppearanceView> {
    const at = { organization: workspace, user: userId };
    const reader = await configuration.snapshot(at);
    const [effective, themeOwn, palOwn, layoutOwn] = await Promise.all([
      resolveEffectiveInterface(reader, installed, at),
      reader.stored(interfaceKeys.theme, "user", at),
      reader.stored(interfaceKeys.palette, "user", at),
      reader.stored(interfaceKeys.layout, "user", at),
    ]);
    const packMeta = resolveInstalledPack(effective.pack, installed);
    const layouts = parseInterfaceLayoutPreferences(layoutOwn.value);
    return {
      pack: effective.pack,
      theme: effective.theme,
      palette: effective.palette,
      paletteLocked: Boolean(effective.paletteLocked),
      palettes: packMeta?.palettes ?? [],
      ...(effective.layout ? { layout: effective.layout } : {}),
      layouts,
      versions: { theme: themeOwn.version, palette: palOwn.version, layout: layoutOwn.version },
    };
  }

  // Enforce installed-pack & palette validation and emit live `admin.interface.changed` even through generic `admin.setting.change`.
  configuration.onChange("workspace.interface", async (scope, place, changes, reader, context) => {
    if (scope !== "organization" && scope !== "installation") return;
    const orgAt = place.organization ? { organization: place.organization } : {};
    let chosenPackId: string | undefined;
    for (const { key, state } of changes) {
      if (key === interfaceKeys.pack && typeof state.value === "string") {
        ensureInstalledPack(state.value);
        chosenPackId = state.value;
      }
    }
    const effectivePackSetting = await reader.resolve(interfaceKeys.pack, orgAt);
    const targetPackMeta = resolveInstalledPack(
      chosenPackId ?? (typeof effectivePackSetting.value === "string" ? effectivePackSetting.value : undefined),
      installed,
    );
    for (const { key, state } of changes) {
      if (key === interfaceKeys.palette && typeof state.value === "string") {
        ensureValidPalette(state.value, targetPackMeta);
      }
    }
    if (scope === "organization" && place.organization && context && events) {
      const relevant = changes.filter(({ key }) => isInterfaceKey(key));
      if (!relevant.length) return;
      const effective = await resolveEffectiveInterface(reader, installed, orgAt);
      const parts = relevant.map(({ key }) => key.slice("workspace.interface.".length));
      await events.publish(
        context,
        interfaceChanged.type,
        {
          pack: effective.pack,
          palette: effective.palette,
          paletteLocked: Boolean(effective.paletteLocked),
          parts,
        },
        { subject: place.organization },
      );
    }
  });

  const capability = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
    availability?: Capability["availability"],
  ): Capability => ({
    definition,
    run: run as Capability["run"],
    ...(availability ? { availability } : {}),
  });

  const personalAvailability = (context: ExecutionContext) => {
    if (context.actor?.kind !== "person" && context.actor?.kind !== "system") {
      return { state: "not_enabled" as const, reason: "Personal appearance preferences apply to signed-in people." };
    }
    return { state: "ready" as const };
  };

  const capabilities: Capability[] = [
    capability<Record<string, never>>(definitions.adminGet, (_input, context) =>
      readAdminView(context.workspace, context.actor.id)),

    capability<{
      pack?: { value?: string | null; expectedVersion: number };
      palette?: { value?: string | null; lock?: string | null; expectedVersion: number };
      expectedWorkspace?: string;
    }>(definitions.adminUpdate, async (input, context) => {
      if (!context.scopes.includes("admin") && !administers(context.role)) {
        throw new WorkspaceError("forbidden", "Only the organization's owners and administrators can change its interface pack.");
      }
      if (input.expectedWorkspace !== undefined && input.expectedWorkspace !== context.workspace) {
        throw new WorkspaceError("conflict", "The active organization changed. Reload the page before saving interface settings.");
      }
      const orgAt = { organization: context.workspace };
      const currentPack = await configuration.value<string>(interfaceKeys.pack, orgAt);
      const nextPackId = input.pack
        ? (input.pack.value === null || input.pack.value === undefined ? undefined : input.pack.value)
        : currentPack;
      const nextPackMeta = nextPackId ? ensureInstalledPack(nextPackId) : resolveInstalledPack(currentPack, installed);
      if (input.palette && typeof input.palette.value === "string") {
        ensureValidPalette(input.palette.value, nextPackMeta);
      }
      const requests: Array<{ key: string; value?: unknown; lock?: string | null; expectedVersion: number; actor: string }> = [];
      if (input.pack) {
        requests.push({
          key: interfaceKeys.pack,
          value: input.pack.value ?? undefined,
          expectedVersion: input.pack.expectedVersion,
          actor: context.actor.id,
        });
      }
      if (input.palette) {
        requests.push({
          key: interfaceKeys.palette,
          value: input.palette.value ?? undefined,
          ...(input.palette.lock !== undefined ? { lock: input.palette.lock } : {}),
          expectedVersion: input.palette.expectedVersion,
          actor: context.actor.id,
        });
      }
      if (requests.length) {
        await configuration.changeMany("organization", orgAt, requests, context);
      }
      await options.onChanged?.(context);
      return readAdminView(context.workspace, context.actor.id);
    }),

    capability<Record<string, never>>(definitions.appearanceGet, (_input, context) => {
      if (context.actor?.kind !== "person" && context.actor?.kind !== "system") {
        throw new WorkspaceError("forbidden", "Personal appearance preferences apply to signed-in people.");
      }
      return readAppearanceView(context.workspace, context.actor.id);
    }, personalAvailability),

    capability<{
      theme?: InterfaceThemeMode;
      palette?: string | null;
      layout?: { pack?: string; pinnedApps?: string[]; hiddenApps?: string[] } | null;
    }>(definitions.appearanceUpdate, async (input, context) => {
      if (context.actor?.kind !== "person" && context.actor?.kind !== "system") {
        throw new WorkspaceError("forbidden", "Personal appearance preferences apply to signed-in people.");
      }
      const at = { organization: context.workspace, user: context.actor.id };
      const current = await readAppearanceView(context.workspace, context.actor.id);
      if (input.palette !== undefined) {
        if (current.paletteLocked) {
          throw new WorkspaceError("forbidden", "Your organization has locked the workspace color palette.");
        }
        if (input.palette !== null) {
          ensureValidPalette(input.palette, resolveInstalledPack(current.pack, installed));
        }
      }
      const requests: Array<{ key: string; value?: unknown; expectedVersion: number; actor: string }> = [];
      if (input.theme !== undefined) {
        requests.push({
          key: interfaceKeys.theme,
          value: input.theme,
          expectedVersion: current.versions.theme,
          actor: context.actor.id,
        });
      }
      if (input.palette !== undefined) {
        requests.push({
          key: interfaceKeys.palette,
          value: input.palette === null ? undefined : input.palette,
          expectedVersion: current.versions.palette,
          actor: context.actor.id,
        });
      }
      if (input.layout !== undefined) {
        const nextLayouts: Record<string, InterfacePackLayout> = { ...current.layouts };
        if (input.layout === null) {
          delete nextLayouts[current.pack];
        } else {
          const targetPack = (input.layout.pack ?? current.pack).trim().toLowerCase();
          if (!INTERFACE_PACK_ID_PATTERN.test(targetPack)) {
            throw new WorkspaceError("invalid_input", `An interface pack id uses lowercase letters, digits and hyphens (got "${targetPack}").`);
          }
          const cleaned = sanitizePackLayout({
            pinnedApps: input.layout.pinnedApps,
            hiddenApps: input.layout.hiddenApps,
          });
          if (cleaned) nextLayouts[targetPack] = cleaned;
          else delete nextLayouts[targetPack];
        }
        requests.push({
          key: interfaceKeys.layout,
          value: JSON.stringify(nextLayouts),
          expectedVersion: current.versions.layout,
          actor: context.actor.id,
        });
      }
      if (requests.length) {
        await configuration.changeMany("user", at, requests, context);
        const updated = await readAppearanceView(context.workspace, context.actor.id);
        if (events) {
          await events.publish(context, appearanceChanged.type, {
            userId: context.actor.id,
            theme: updated.theme,
            palette: updated.palette,
          });
        }
        return updated;
      }
      return current;
    }, personalAvailability),
  ];

  return { capabilities, readAdminView, readAppearanceView };
}
