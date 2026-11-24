import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  catalogCapabilities as definitions, catalogPublished, type CatalogMode, type LanguagePackDraft, type LanguagePackVersion, type PackFinding,
  type PackKind, type PackPublished, type PackValidation,
} from "@open-workspace/core/language-packs";
import { interfaceLanguages, type LocaleTag } from "@open-workspace/core/localization";
import { canonicalize } from "@open-workspace/intl/negotiate";
import { canonicalEntries, checkEntries, glossaryFits } from "@open-workspace/intl/packs";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { GlossaryReader } from "@open-workspace/server-core/glossaries";
import type { LanguagePackRepository, StoredPack } from "@open-workspace/server-core/language-packs";
import { requireAdministrator } from "./glossaries.ts";

/*
 * An organization's language packs (G3.2; GLB-022 to GLB-024, GLB-060). An administrator checks a pack, publishes it
 * as the next version of that language's pack, and may publish an earlier version's texts again. Each publication
 * names the version it replaces, so of two administrators publishing at once the one who read an older version is
 * refused (GAT-08), and each publishes `localization.catalog.published` with the change, in its transaction.
 */

interface Dependencies {
  repository: LanguagePackRepository;
  events: Events;
  glossaries?: GlossaryReader;
  mode: CatalogMode;
  now?: () => Date;
  /** Told after an organization's packs changed, so that what is read of them is read again. */
  changed?(workspace: string): void;
}

const hashOf = (entries: StoredPack["entries"]) => createHash("sha256").update(canonicalEntries(entries)).digest("hex");

/** The canonical tag of one of the interface languages, or why it is not one. */
function languageOf(locale: string): { tag?: LocaleTag; problem?: PackFinding } {
  const tag = canonicalize(locale);
  const language = interfaceLanguages.find((candidate) => candidate.tag === tag);
  if (!tag || !language) return { problem: { code: "locale", message: `${locale} is not one of the workspace's interface languages.` } };
  return { tag };
}

/** A release that translates a language completely is overridden; any other needs packs the deployment manages. */
export const packKind = (locale: LocaleTag): PackKind => interfaceLanguages.find(({ tag }) => tag === locale)?.state === "complete" ? "override" : "managed";

export function manageCatalogs({ repository, events, glossaries, mode, now = () => new Date(), changed }: Dependencies): Capability[] {
  async function validate(draft: LanguagePackDraft, context: ExecutionContext): Promise<PackValidation & { locale?: LocaleTag }> {
    const problems: PackFinding[] = [];
    const { tag, problem } = languageOf(draft.locale);
    if (problem) problems.push(problem);
    const kind = tag ? packKind(tag) : "override";
    if (kind === "managed" && mode !== "managed") {
      problems.push({ code: "mode", message: `The release has no texts of its own for ${tag} yet. Its packs can be published only where the deployment manages language packs (WORKSPACE_I18N_CATALOG_MODE=managed).` });
    }
    let terms: { source: string; target: string }[] = [];
    if (draft.glossary) {
      const glossary = await glossaries?.get(context.workspace, draft.glossary);
      if (!glossary) problems.push({ code: "glossary", message: `The organization has no glossary ${draft.glossary}.` });
      else if (!glossaryFits(glossary.from, "en") || (tag && !glossaryFits(glossary.to, tag))) {
        problems.push({ code: "glossary", message: `The glossary ${draft.glossary} translates ${glossary.from} into ${glossary.to}, not English into ${tag ?? draft.locale}.` });
      } else terms = glossary.terms;
    }
    const checked = await checkEntries(draft.entries, terms);
    problems.push(...checked.problems);
    return { valid: problems.length === 0, kind, problems, warnings: checked.warnings, entries: checked.entries, reviewed: checked.reviewed, ...(tag ? { locale: tag } : {}) };
  }

  async function publish(context: ExecutionContext, pack: StoredPack, expectedVersion: number) {
    const published = await repository.atomically(async (store) => {
      const latest = await store.latest(context.workspace, pack.version.locale);
      if ((latest?.version ?? 0) !== expectedVersion) {
        throw new WorkspaceError("conflict", `The ${pack.version.locale} pack is at version ${latest?.version ?? 0}, not ${expectedVersion}. Read it again before publishing.`);
      }
      const version: LanguagePackVersion = { ...pack.version, version: expectedVersion + 1 };
      await store.add(context.workspace, { version, entries: pack.entries });
      const { locale, hash, restores } = version;
      await events.publish<PackPublished>(context, catalogPublished.type, { locale, version: version.version, hash, ...(restores ? { restores } : {}) });
      return version;
    });
    changed?.(context.workspace);
    return published;
  }

  function language(locale: string) {
    const { tag, problem } = languageOf(locale);
    if (!tag) throw new WorkspaceError("invalid_input", problem!.message);
    return tag;
  }

  return [{
    definition: definitions.list,
    async run(_input, context) {
      requireAdministrator(context, "its language packs");
      const packs = new Map((await repository.current(context.workspace)).map((pack) => [pack.locale, pack]));
      return { mode, languages: interfaceLanguages.map(({ tag, state }) => ({ locale: tag, bundled: state, ...(packs.has(tag) ? { pack: packs.get(tag) } : {}) })) };
    },
  }, {
    definition: definitions.get,
    async run(input, context) {
      requireAdministrator(context, "its language packs");
      const locale = language(String(input.locale));
      const history = await repository.history(context.workspace, locale);
      const version = input.version === undefined ? history[0]?.version : Number(input.version);
      const pack = version === undefined ? undefined : await repository.get(context.workspace, locale, version);
      if (!pack) throw new WorkspaceError("not_found", `The organization has published no ${locale} pack${input.version === undefined ? "" : ` with version ${input.version}`}.`);
      return { current: pack.version, entries: pack.entries, history };
    },
  }, {
    definition: definitions.validate,
    async run(input, context) {
      requireAdministrator(context, "its language packs");
      const { locale: _locale, ...result } = await validate(input as unknown as LanguagePackDraft, context);
      return result;
    },
  }, {
    definition: definitions.publish,
    async run(input, context) {
      requireAdministrator(context, "its language packs");
      const { expectedVersion, ...draft } = input as unknown as LanguagePackDraft & { expectedVersion: number };
      const checked = await validate(draft, context);
      if (!checked.valid) {
        const shown = checked.problems.slice(0, 5).map(({ message }) => message).join(" ");
        throw new WorkspaceError("invalid_input", `The pack was not published: ${checked.problems.length} problem${checked.problems.length === 1 ? "" : "s"}. ${shown}`, {
          hint: "Check the pack with localization.catalog.validate to see every problem.", hintCapabilities: [definitions.validate.id],
        });
      }
      return publish(context, {
        version: {
          locale: checked.locale!, version: expectedVersion + 1, kind: checked.kind, hash: hashOf(draft.entries), entries: checked.entries, reviewed: checked.reviewed,
          ...(draft.glossary ? { glossary: draft.glossary } : {}), publishedBy: context.actor.id, publishedAt: now().toISOString(),
        },
        entries: draft.entries,
      }, expectedVersion);
    },
  }, {
    definition: definitions.rollback,
    async run(input, context) {
      requireAdministrator(context, "its language packs");
      const locale = language(String(input.locale));
      const earlier = await repository.get(context.workspace, locale, Number(input.version));
      if (!earlier) throw new WorkspaceError("not_found", `The organization has published no ${locale} pack with version ${input.version}.`);
      if (earlier.version.kind === "managed" && mode !== "managed") {
        throw new WorkspaceError("forbidden", `The deployment no longer manages language packs, so the ${locale} pack, which provides a language of its own, cannot be published again.`);
      }
      return publish(context, {
        version: { ...earlier.version, restores: earlier.version.version, publishedBy: context.actor.id, publishedAt: now().toISOString() },
        entries: earlier.entries,
      }, Number(input.expectedVersion));
    },
  }, {
    definition: definitions.texts,
    async run(input, context) {
      const locale = language(String(input.locale));
      const pack = await repository.get(context.workspace, locale, Number(input.version));
      if (!pack) throw new WorkspaceError("not_found", `The organization has published no ${locale} pack with version ${input.version}.`);
      const entries = Object.fromEntries(Object.entries(pack.entries).map(([id, { source, text }]) => [id, { source, text }]));
      return { locale, version: pack.version.version, hash: pack.version.hash, entries };
    },
  }];
}

/** How long the organizations' current packs are read from memory before they are read again, on another machine. */
const CURRENT_FOR_MS = 10_000;

/**
 * The revision of the texts one context resolves with: the organization's current pack for its language, so that a
 * page loads that version and caches by it, or the release's alone.
 *
 * A context is resolved on many paths, some of them inside another module's transaction, such as handing an event to
 * its subscribers, where SQLite allows no other read. So the current packs are kept in memory by organization, read
 * again after a publish here or after a few seconds, and a read that cannot be made then answers the release's texts:
 * only a page shows texts, and a page's own read is never inside a transaction.
 */
export function currentPacks(repository: LanguagePackRepository, mode: CatalogMode, now: () => number = Date.now) {
  const known = new Map<string, { at: number; packs: LanguagePackVersion[] }>();
  return {
    changed(workspace: string) { known.delete(workspace); },
    async pack(workspace: string, locale: string) {
      let entry = known.get(workspace);
      if (!entry || now() - entry.at > CURRENT_FOR_MS) {
        try {
          entry = { at: now(), packs: await repository.current(workspace) };
          known.set(workspace, entry);
        } catch {
          if (!entry) return undefined;
        }
      }
      const pack = entry.packs.find((candidate) => candidate.locale === locale);
      // A pack that provides a language of its own counts only while the deployment manages its packs.
      return pack && (pack.kind === "override" || mode === "managed") ? pack : undefined;
    },
  };
}
