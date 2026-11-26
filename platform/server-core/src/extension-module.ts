import { createHash } from "node:crypto";
import { extensionText, type ExtensionManifest } from "@open-workspace/core/extensions";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema } from "@open-workspace/core/files";
import { FALLBACK_LANGUAGE, interfaceLanguages } from "@open-workspace/core/localization";
import { fallbackChain } from "@open-workspace/intl/negotiate";
import { CAPABILITIES, type Capability } from "./capabilities.ts";
import { callerOf, DOCUMENTS } from "./documents.ts";
import { PLATFORM_API, type ServerModule } from "./module.ts";

const languages = interfaceLanguages.map(language => language.tag);

/** Installed data contributes normal host capabilities. The package that authored it is never imported here. */
export function extensionModule(extension: ExtensionManifest): ServerModule {
  const actions = extension.fileActions ?? [];
  return {
    manifest: { id: extension.id, version: extension.version, platform: PLATFORM_API, requires: actions.length ? [DOCUMENTS, CAPABILITIES] : [] },
    start(_host, services) {
      const capabilities = actions.map((action): Capability => ({
        definition: {
          id: action.id, module: extension.id, version: 1, kind: "command", effect: "write", execution: "inline",
          openWorld: false, idempotent: false, requires: { scopes: ["write"] }, channels: ["http", "mcp", "cli", "automation"],
          acts: [{ act: "copy", resource: "drive.file", undo: "drive.file.trash" }],
          description: action.description, input: { type: "object", additionalProperties: false, required: ["id"],
            properties: { id: { type: "string", minLength: 1, description: "The source file ID." } } }, output: fileEntrySchema,
        },
        async run(input, context) {
          const source = await services.get(DOCUMENTS).find(callerOf(context), input.id as string);
          if (!source) throw new WorkspaceError("not_found", "The source file is unavailable.");
          if (!action.allowedKinds.includes(source.kind)) throw new WorkspaceError("forbidden", "The company rule does not allow this file kind.");
          const locale = context.localization?.uiLocale ?? FALLBACK_LANGUAGE;
          const prefix = extensionText(action.copyNamePrefix, fallbackChain(locale, languages, FALLBACK_LANGUAGE));
          const key = context.idempotencyKey && createHash("sha256").update(JSON.stringify([action.id, context.idempotencyKey])).digest("hex");
          return services.get(CAPABILITIES).execute("drive.file.copy", { id: source.id, expectedKind: source.kind, name: prefix + " " + source.name },
            { ...context, idempotencyKey: key });
        },
      }));
      return { capabilities };
    },
  };
}
