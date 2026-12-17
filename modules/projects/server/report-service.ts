import { randomUUID } from "node:crypto";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  PROJECT_EVENTS,
  GOAL_REPORT_FORMATS,
  type ProjectRecord,
  type GoalAdvisorFinding,
  type GoalReportArtifact,
  type GoalReportEvidenceRef,
  type GoalReportFormat,
  type GoalReportGeneratorKind,
  type GoalWatch,
} from "@open-workspace/core/projects";
import type { DecisionRecord } from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { isModelConfigured, type ModelService } from "@open-workspace/server-core/models";
import { PROJECT_BRIEF_USE } from "./brief-service.ts";
import type { DecisionEvidenceService } from "./evidence-service.ts";
import type { GoalAdvisorService } from "./project-advisor-service.ts";
import {
  materializeGoalReport,
  type ProjectsRepository,
  type StoredGoalReport,
} from "./project-repository.ts";
import type { ProjectsService } from "./project-service.ts";
import type { GoalWatchService } from "./project-watch-service.ts";
import type { createProjectRecordsService } from "./service.ts";

/*
 * Flexible Three-Format Project Report Service (ADR 0122).
 *
 * Generates executive briefings from any active or archived Project in:
 *   - `site`     — Interactive Briefing Site (`sites.project.create`) with embedded
 *                  companion Doc/Slide links and clickable `[E#]` verified evidence cards.
 *   - `smartdoc` — Pageless Smart Doc (`office.document.create`, Markdown) with Decision Chain Appendix.
 *   - `doc`      — Paged Document (`office.document.create`, structured headings & paragraphs).
 *   - `slide`    — Presentation Deck (`office.document.create`, 4–5 executive slides + speaker notes).
 *
 * Key invariants:
 *   1. Zero cross-module imports: all artifacts are materialized strictly through `CapabilityRegistry.execute`.
 *   2. Server-verified evidence chain: `[E1]`, `[E2]`, ... tags are assembled ONLY from sources the caller
 *      can currently read under live rights; clicking any evidence link re-checks the visitor's live rights.
 *   3. Works 100% deterministically with zero AI model configured; when a model is configured, enriches the
 *      executive summary & highlights to match `audience` and `prompt` while citing strictly `[E#]` tags.
 */

export interface GenerateGoalReportInput {
  projectId: string;
  format: GoalReportFormat;
  title?: string;
  audience?: string;
  prompt?: string;
  companionReportIds?: string[];
  generatedByKind?: GoalReportGeneratorKind;
}

export interface GoalReportServiceOptions {
  goalsRepository: ProjectsRepository;
  goalsService: ProjectsService;
  decisionsService: ReturnType<typeof createProjectRecordsService>;
  evidenceService?: DecisionEvidenceService;
  advisorService: GoalAdvisorService;
  watchService: GoalWatchService;
  capabilities: () => CapabilityRegistry | undefined;
  models?: () => ModelService | undefined;
  memberships?: Memberships;
  events: Events;
  now?: () => number;
}

interface SynthesizedNarrative {
  executiveSummary: string;
  keyHighlights: string[];
  risksAndConditions: string[];
  nextSteps: string[];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeSiteHref(href: string): string {
  const trimmed = href.trim();
  if (trimmed.startsWith("#/")) return `/${trimmed}`;
  if (trimmed.startsWith("/") || trimmed.startsWith("https://")) return trimmed;
  return "#";
}

function formatDateShort(iso: string): string {
  return iso.slice(0, 10);
}

function parseHrefVersionHints(href: string): { docVersion?: number; nativeRevision?: number } {
  const docMatch = /[?&]docVersion=(\d+)/.exec(href);
  const nativeMatch = /[?&]nativeRevision=(\d+)/.exec(href);
  return {
    ...(docMatch ? { docVersion: Number(docMatch[1]) } : {}),
    ...(nativeMatch ? { nativeRevision: Number(nativeMatch[1]) } : {}),
  };
}

function parsePinnedRevisionHints(rev?: string, nativeRev?: number): { docVersion?: number; nativeRevision?: number } {
  const result: { docVersion?: number; nativeRevision?: number } = {};
  if (typeof nativeRev === "number" && Number.isFinite(nativeRev)) {
    result.nativeRevision = nativeRev;
  } else if (rev) {
    const collab = /^collab:(\d+)$/.exec(rev.trim());
    if (collab) result.nativeRevision = Number(collab[1]);
    const ver = /^v?(\d+)$/.exec(rev.trim());
    if (ver && Number(ver[1]) < 1_000_000_000_000) result.docVersion = Number(ver[1]);
  }
  return result;
}

function bindingHref(binding: ProjectRecord["bindings"][number]): string {
  const { resource, pinnedRevision, pinnedNativeRevision } = binding;
  if (resource.type === "drive.file" || resource.type === "file") {
    const base = `#/file/${encodeURIComponent(resource.id)}`;
    const hints = parsePinnedRevisionHints(pinnedRevision, pinnedNativeRevision);
    const params = new URLSearchParams();
    if (hints.docVersion !== undefined || hints.nativeRevision !== undefined) {
      params.set("viewSnapshot", "1");
      if (hints.docVersion !== undefined) params.set("docVersion", String(hints.docVersion));
      if (hints.nativeRevision !== undefined) params.set("nativeRevision", String(hints.nativeRevision));
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }
  if (resource.type === "approvals.request") return `#/approvals/${encodeURIComponent(resource.id)}`;
  if (resource.type === "meet.meeting") return `#/meet/${encodeURIComponent(resource.id)}`;
  if (resource.type === "chat.conversation") return `#/chat/${encodeURIComponent(resource.id)}`;
  if (resource.type === "projects.decision") return `#/projects/${encodeURIComponent(resource.id)}`;
  if (resource.type === "sites.site") return `#/sites/${encodeURIComponent(resource.id)}`;
  return `#/projects/p/${encodeURIComponent(binding.projectId)}`;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function cleanLines(value: unknown, limit = 6): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim())
    .slice(0, limit);
}

function formatLabelOf(format: GoalReportFormat): string {
  if (format === "site") return "Briefing Site";
  if (format === "smartdoc") return "Smart Doc";
  if (format === "doc") return "Document";
  return "Presentation";
}

export function createGoalReportService(options: GoalReportServiceOptions) {
  const {
    goalsRepository,
    goalsService,
    decisionsService,
    evidenceService,
    advisorService,
    watchService,
    capabilities,
    models,
    memberships,
    events,
    now = Date.now,
  } = options;

  async function resolveNames(workspaceId: string, userIds: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(userIds.filter(Boolean))];
    const map = new Map<string, string>();
    if (!unique.length || !memberships) return map;
    const people = await memberships.people(workspaceId, unique).catch(() => []);
    for (const p of people) {
      if (p.id && p.name) map.set(p.id, p.name);
    }
    return map;
  }

  function personLabel(names: Map<string, string>, userId: string): string {
    return names.get(userId) ?? userId;
  }

  function buildDeterministicNarrative(args: {
    goal: ProjectRecord;
    decisions: DecisionRecord[];
    findings: GoalAdvisorFinding[];
    watches: GoalWatch[];
    evidenceRefs: GoalReportEvidenceRef[];
    names: Map<string, string>;
    audience?: string;
    prompt?: string;
  }): SynthesizedNarrative {
    const { goal, decisions, findings, watches, evidenceRefs, names, audience, prompt } = args;
    const decided = decisions.filter((d) => d.state === "decided");
    const open = decisions.filter((d) => d.state !== "decided" && d.state !== "withdrawn");
    const refTags = evidenceRefs.slice(0, 4).map((e) => `[${e.tag}]`).join(" ");

    const summaryParts: string[] = [];
    summaryParts.push(
      `Project "${goal.title}" is currently ${goal.state}${goal.archivedAt ? ` (archived ${formatDateShort(goal.archivedAt)})` : ""}, owned by ${personLabel(names, goal.ownerId)}.`,
    );
    if (goal.summary) summaryParts.push(goal.summary);
    summaryParts.push(
      `It tracks ${decisions.length} linked decision(s) (${decided.length} decided, ${open.length} open), ${goal.bindings.length} bound resource(s), and ${evidenceRefs.length} verified evidence item(s)${refTags ? ` (${refTags})` : ""}.`,
    );
    if (audience) summaryParts.push(`Tailored for: ${audience}.`);
    if (prompt) summaryParts.push(`Focus requested: ${prompt}.`);

    const keyHighlights: string[] = [];
    for (const d of decisions) {
      const tag = evidenceRefs.find((e) => e.decisionId === d.id)?.tag;
      const suffix = tag ? ` [${tag}]` : "";
      if (d.choice) {
        const chosenOpt = d.options.find((o) => o.id === d.choice?.optionId);
        keyHighlights.push(
          `Decided "${d.question}": chose "${chosenOpt?.title ?? d.choice.optionId}" by ${personLabel(names, d.choice.decidedBy)} on ${formatDateShort(d.choice.decidedAt)}${d.choice.rationale ? ` — ${d.choice.rationale}` : ""}.${suffix}`,
        );
      } else {
        keyHighlights.push(`In progress (${d.state}): "${d.question}" (${d.options.length} option(s), ${d.materials.length} material(s)).${suffix}`);
      }
    }
    if (!keyHighlights.length) {
      keyHighlights.push(`No linked decisions recorded yet under "${goal.title}".`);
    }

    const risksAndConditions: string[] = [];
    for (const f of findings.filter((item) => item.status === "open").slice(0, 5)) {
      risksAndConditions.push(`[${f.severity.toUpperCase()} · ${f.kind}] ${f.title}: ${f.summary}`);
    }
    for (const w of watches.filter((item) => item.status === "triggered").slice(0, 4)) {
      risksAndConditions.push(`[WATCH TRIGGERED] ${w.conditionSummary}${w.linkedReviewId ? ` (Review ${w.linkedReviewId})` : ""}`);
    }
    if (!risksAndConditions.length) {
      risksAndConditions.push("No unresolved advisor findings or triggered post-decision watches.");
    }

    const nextSteps: string[] = [];
    if (open.length > 0) {
      nextSteps.push(`Finalize ${open.length} open decision(s) before ${goal.deadlineAt ? formatDateShort(goal.deadlineAt) : "target close"}.`);
    }
    const activeWatches = watches.filter((w) => w.status === "watching");
    if (activeWatches.length > 0) {
      nextSteps.push(`Monitor ${activeWatches.length} active post-decision watch(es) for drift or follow-up review triggers.`);
    }
    if (goal.state === "active" && open.length === 0 && decided.length > 0) {
      nextSteps.push("All linked decisions are decided; archive the Project to freeze its evidence snapshot.");
    }
    if (!nextSteps.length) {
      nextSteps.push("Review verified evidence links in the attached Decision Chain and share with stakeholders under live access controls.");
    }

    return {
      executiveSummary: summaryParts.join(" "),
      keyHighlights,
      risksAndConditions,
      nextSteps,
    };
  }

  async function maybeSynthesizeWithModel(
    context: ExecutionContext,
    goal: ProjectRecord,
    deterministic: SynthesizedNarrative,
    args: {
      decisions: DecisionRecord[];
      findings: GoalAdvisorFinding[];
      watches: GoalWatch[];
      evidenceRefs: GoalReportEvidenceRef[];
      names: Map<string, string>;
      audience?: string;
      prompt?: string;
    },
  ): Promise<{ narrative: SynthesizedNarrative; usedModel: boolean }> {
    const modelSvc = models?.();
    if (!modelSvc) return { narrative: deterministic, usedModel: false };
    const configured = await isModelConfigured(modelSvc, context.workspace).catch(() => false);
    if (!configured) return { narrative: deterministic, usedModel: false };

    const payload = {
      goal: {
        title: goal.title,
        summary: goal.summary ?? null,
        state: goal.state,
        owner: personLabel(args.names, goal.ownerId),
        deadlineAt: goal.deadlineAt ?? null,
        archivedAt: goal.archivedAt ?? null,
      },
      audience: args.audience ?? "Executive & decision stakeholders",
      userPrompt: args.prompt ?? null,
      decisions: args.decisions.map((d) => ({
        question: d.question,
        state: d.state,
        chosenOption: d.choice
          ? (d.options.find((o) => o.id === d.choice?.optionId)?.title ?? d.choice.optionId)
          : null,
        decidedBy: d.choice ? personLabel(args.names, d.choice.decidedBy) : null,
        decidedAt: d.choice?.decidedAt ?? null,
        rationale: d.choice?.rationale ?? null,
      })),
      advisorFindings: args.findings.slice(0, 8).map((f) => ({
        kind: f.kind,
        severity: f.severity,
        status: f.status,
        title: f.title,
        summary: f.summary,
      })),
      watches: args.watches.slice(0, 8).map((w) => ({
        kind: w.kind,
        status: w.status,
        conditionSummary: w.conditionSummary,
      })),
      verifiedEvidenceCatalog: args.evidenceRefs.map((e) => ({
        tag: `[${e.tag}]`,
        label: e.label,
        resourceType: e.resource.type,
        revision: e.revision ?? null,
        docVersion: e.docVersion ?? null,
      })),
    };

    try {
      const response = await modelSvc.generate(
        {
          use: PROJECT_BRIEF_USE,
          authorize: async () => {
            await goalsService.getGoal(context, goal.id);
          },
          messages: [
            {
              role: "system",
              content:
                "You are an enterprise decision reporting assistant for Open Workspace. " +
                "Write a serious, concise executive briefing strictly grounded in the authorized JSON payload. " +
                "Cite verified items ONLY using their exact bracket tags from verifiedEvidenceCatalog (e.g. [E1], [E2]). " +
                "NEVER invent evidence tags, figures, dates, approvals, or commitments not present in the payload. " +
                "If userPrompt is written in Chinese, write the narrative in Chinese; otherwise match the language of the goal title/prompt. " +
                "Respond with strict JSON having keys: executiveSummary (string), keyHighlights (string[]), risksAndConditions (string[]), nextSteps (string[]).",
            },
            {
              role: "user",
              content: JSON.stringify(payload),
            },
          ],
          maxOutputTokens: 1100,
        },
        context,
      );
      const parsed = tryParseJsonObject(response.text);
      if (!parsed) return { narrative: deterministic, usedModel: false };
      const executiveSummary =
        typeof parsed.executiveSummary === "string" && parsed.executiveSummary.trim().length > 0
          ? parsed.executiveSummary.trim()
          : deterministic.executiveSummary;
      const keyHighlights = cleanLines(parsed.keyHighlights, 8);
      const risksAndConditions = cleanLines(parsed.risksAndConditions, 6);
      const nextSteps = cleanLines(parsed.nextSteps, 6);
      return {
        usedModel: true,
        narrative: {
          executiveSummary,
          keyHighlights: keyHighlights.length ? keyHighlights : deterministic.keyHighlights,
          risksAndConditions: risksAndConditions.length ? risksAndConditions : deterministic.risksAndConditions,
          nextSteps: nextSteps.length ? nextSteps : deterministic.nextSteps,
        },
      };
    } catch {
      return { narrative: deterministic, usedModel: false };
    }
  }

  function escapeSmartDocProse(value: string): string {
    // @univer-cli/doc-markdown-facade enables remark-directive, where `:token` (e.g. `14:30`, `1:2`, `v2:2`)
    // or leading `:::` fails compilation as an unknown directive unless escaped.
    return value
      .replace(/^(::+)/gm, "\\$1")
      .replace(/(?<!\\):(?=[A-Za-z0-9])/g, (match, offset: number, source: string) => {
        const before = source.slice(Math.max(0, offset - 8), offset);
        const after = source.slice(offset, offset + 4);
        if (/https?$/i.test(before) && after.startsWith("://")) return match;
        if (/mailto$/i.test(before)) return match;
        return "\\:";
      });
  }

  function renderMarkdownReport(args: {
    title: string;
    goal: ProjectRecord;
    narrative: SynthesizedNarrative;
    decisions: DecisionRecord[];
    findings: GoalAdvisorFinding[];
    watches: GoalWatch[];
    evidenceRefs: GoalReportEvidenceRef[];
    companions: GoalReportArtifact[];
    names: Map<string, string>;
    audience?: string;
    createdAtIso: string;
    smartdoc: boolean;
  }): string {
    const { title, goal, narrative, decisions, findings, watches, evidenceRefs, companions, names, audience, createdAtIso, smartdoc } = args;
    const safe = (value: string) => (smartdoc ? escapeSmartDocProse(value) : value);
    const lines: string[] = [];
    lines.push(`# ${safe(title)}`);
    lines.push("");
    lines.push(safe(`Goal: ${goal.title} | Status: ${goal.state} | Owner: ${personLabel(names, goal.ownerId)} | Generated: ${formatDateShort(createdAtIso)}`));
    if (audience) lines.push(safe(`Audience: ${audience}`));
    if (goal.archivedAt) lines.push(safe(`Archived Snapshot: ${formatDateShort(goal.archivedAt)}`));
    lines.push("");

    lines.push("## Executive Summary");
    lines.push(safe(narrative.executiveSummary));
    lines.push("");

    lines.push("## Key Highlights");
    for (const item of narrative.keyHighlights) {
      lines.push(smartdoc ? `- ${safe(item)}` : `• ${item}`);
    }
    lines.push("");

    lines.push("## Linked Decisions & Approvals");
    if (decisions.length === 0) {
      lines.push("No decisions recorded yet under this Project.");
    } else {
      for (const d of decisions) {
        lines.push(`### ${safe(d.question)}`);
        lines.push(safe(`State: ${d.state} | Owner: ${personLabel(names, d.ownerId)}`));
        if (d.choice) {
          const chosen = d.options.find((o) => o.id === d.choice?.optionId);
          lines.push(safe(`Decision: ${chosen?.title ?? d.choice.optionId} (decided by ${personLabel(names, d.choice.decidedBy)} on ${formatDateShort(d.choice.decidedAt)})`));
          if (d.choice.rationale) lines.push(safe(`Rationale: ${d.choice.rationale}`));
        }
        if (d.options.length > 0) {
          lines.push(safe(`Options evaluated: ${d.options.map((o) => o.title).join(", ")}`));
        }
        lines.push("");
      }
    }

    lines.push("## Advisor Findings & Post-Decision Monitoring");
    for (const item of narrative.risksAndConditions) {
      lines.push(smartdoc ? `- ${safe(item)}` : `• ${item}`);
    }
    if (findings.length > 0) {
      lines.push("");
      lines.push("### Advisor Log");
      for (const f of findings.slice(0, 10)) {
        lines.push(smartdoc ? `- ${safe(`[${f.severity.toUpperCase()} / ${f.status}] ${f.title} — ${f.summary}`)}` : `[${f.severity.toUpperCase()} / ${f.status}] ${f.title} — ${f.summary}`);
      }
    }
    if (watches.length > 0) {
      lines.push("");
      lines.push("### Post-Decision Watches");
      for (const w of watches.slice(0, 10)) {
        lines.push(smartdoc ? `- ${safe(`[${w.status.toUpperCase()} · ${w.kind}] ${w.conditionSummary}`)}` : `[${w.status.toUpperCase()} · ${w.kind}] ${w.conditionSummary}`);
      }
    }
    lines.push("");

    lines.push("## Recommended Next Steps");
    for (const step of narrative.nextSteps) {
      lines.push(smartdoc ? `- ${safe(step)}` : `• ${step}`);
    }
    lines.push("");

    if (companions.length > 0) {
      lines.push("## Companion Briefing Materials");
      for (const comp of companions) {
        lines.push(smartdoc ? `- [${safe(comp.title)} (${formatLabelOf(comp.format)})](${comp.href})` : `${comp.title} (${formatLabelOf(comp.format)}): ${comp.href}`);
      }
      lines.push("");
    }

    lines.push("## Verified Evidence & Decision Chain");
    lines.push("Every item below links to its authoritative workspace source or historical version snapshot and enforces visitor live permissions on open.");
    if (evidenceRefs.length === 0) {
      lines.push("No bound resources or evidence items were attached at report generation time.");
    } else {
      for (const ref of evidenceRefs) {
        const versionSuffix = ref.docVersion !== undefined
          ? ` (v${ref.docVersion}${ref.nativeRevision !== undefined ? ` / rev ${ref.nativeRevision}` : ""})`
          : ref.revision
            ? ` (${ref.revision})`
            : "";
        lines.push(
          smartdoc
            ? `- **[${ref.tag}]** [${safe(`${ref.label}${versionSuffix}`)}](${ref.href}) — ${safe(ref.resource.type)}`
            : `[${ref.tag}] ${ref.label}${versionSuffix} [${ref.resource.type}] -> ${ref.href}`,
        );
      }
    }
    return lines.join("\n");
  }

  function renderSlideDeck(args: {
    title: string;
    goal: ProjectRecord;
    narrative: SynthesizedNarrative;
    decisions: DecisionRecord[];
    findings: GoalAdvisorFinding[];
    watches: GoalWatch[];
    evidenceRefs: GoalReportEvidenceRef[];
    companions: GoalReportArtifact[];
    names: Map<string, string>;
    audience?: string;
    createdAtIso: string;
  }): Array<{ layout: string; title: string; body?: string; notes?: string }> {
    const { title, goal, narrative, decisions, findings, watches, evidenceRefs, companions, names, audience, createdAtIso } = args;
    const slides: Array<{ layout: string; title: string; body?: string; notes?: string }> = [];

    slides.push({
      layout: "title",
      title,
      body: [
        `Project: ${goal.title} (${goal.state})`,
        `Owner: ${personLabel(names, goal.ownerId)} · Date: ${formatDateShort(createdAtIso)}`,
        ...(audience ? [`Audience: ${audience}`] : []),
      ].join("\n"),
      notes: narrative.executiveSummary,
    });

    slides.push({
      layout: "title_and_body",
      title: "Executive Summary & Key Highlights",
      body: [narrative.executiveSummary, ...narrative.keyHighlights.slice(0, 5)].join("\n"),
      notes: `Goal Dashboard: #/projects/p/${encodeURIComponent(goal.id)}`,
    });

    const decisionLines = decisions.length > 0
      ? decisions.slice(0, 6).map((d) => {
          if (d.choice) {
            const opt = d.options.find((o) => o.id === d.choice?.optionId);
            return `${d.question}: ${opt?.title ?? d.choice.optionId} (${personLabel(names, d.choice.decidedBy)}, ${formatDateShort(d.choice.decidedAt)})`;
          }
          return `${d.question} — ${d.state} (${d.options.length} options)`;
        })
      : ["No linked decisions finalized yet."];
    slides.push({
      layout: "title_and_body",
      title: "Decisions, Approvals & Rationale",
      body: decisionLines.join("\n"),
      notes: decisions
        .filter((d) => d.choice?.rationale)
        .map((d) => `${d.question}: ${d.choice!.rationale}`)
        .join("\n"),
    });

    slides.push({
      layout: "title_and_body",
      title: "Advisor Findings, Watches & Next Steps",
      body: [
        ...narrative.risksAndConditions.slice(0, 4),
        ...narrative.nextSteps.slice(0, 3),
      ].join("\n"),
      notes: `Advisor findings: ${findings.length}; Post-decision watches: ${watches.length}.`,
    });

    const evidenceBody = evidenceRefs.length > 0
      ? evidenceRefs.slice(0, 8).map((ref) => {
          const ver = ref.docVersion !== undefined ? ` v${ref.docVersion}` : ref.revision ? ` (${ref.revision})` : "";
          return `[${ref.tag}] ${ref.label}${ver} [${ref.resource.type}]`;
        })
      : ["No evidence items attached yet."];
    const evidenceNotes = [
      "Open the 'Attached Decision Chain' drawer in the editor top bar for clickable deep-links:",
      ...evidenceRefs.map((ref) => `[${ref.tag}] ${ref.label}: ${ref.href}`),
      ...companions.map((comp) => `Companion ${formatLabelOf(comp.format)} — ${comp.title}: ${comp.href}`),
    ].join("\n");
    slides.push({
      layout: "title_and_body",
      title: "Verified Evidence & Decision Chain",
      body: evidenceBody.join("\n"),
      notes: evidenceNotes,
    });

    return slides;
  }

  function renderBriefingSite(args: {
    title: string;
    goal: ProjectRecord;
    narrative: SynthesizedNarrative;
    decisions: DecisionRecord[];
    findings: GoalAdvisorFinding[];
    watches: GoalWatch[];
    evidenceRefs: GoalReportEvidenceRef[];
    companions: GoalReportArtifact[];
    names: Map<string, string>;
    audience?: string;
    createdAtIso: string;
  }): { html: string; css: string } {
    const { title, goal, narrative, decisions, findings, watches, evidenceRefs, companions, names, audience, createdAtIso } = args;
    const css = `:root { --ow-site-primary: #1a73e8; --ow-site-surface: #ffffff; --ow-site-text: #202124; --ow-site-muted: #5f6368; --ow-site-border: #dadce0; --ow-site-bg: #f8f9fa; }
* { box-sizing: border-box; }
body { margin: 0; font-family: "Inter", "Google Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: var(--ow-site-text); background: var(--ow-site-bg); line-height: 1.6; }
.hero { background: var(--ow-site-surface); border-bottom: 1px solid var(--ow-site-border); padding: 40px 32px 28px; }
.hero-inner, main { max-width: 980px; margin: 0 auto; }
.eyebrow { display: inline-flex; gap: 8px; align-items: center; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--ow-site-primary); margin-bottom: 10px; }
h1 { margin: 0 0 10px; font-size: 32px; line-height: 1.25; }
.meta { display: flex; flex-wrap: wrap; gap: 14px; font-size: 13px; color: var(--ow-site-muted); }
.pill { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #e8f0fe; color: #1967d2; font-size: 12px; font-weight: 600; }
.pill-warn { background: #fef7e0; color: #b06000; }
.pill-alert { background: #fce8e6; color: #c5221f; }
main { padding: 28px 32px 56px; display: grid; gap: 20px; }
section.card { background: var(--ow-site-surface); border: 1px solid var(--ow-site-border); border-radius: 12px; padding: 22px 24px; }
h2 { margin: 0 0 12px; font-size: 18px; }
h3 { margin: 0 0 6px; font-size: 15px; }
ul.clean { margin: 0; padding-left: 20px; display: grid; gap: 6px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
.subcard { border: 1px solid var(--ow-site-border); border-radius: 10px; padding: 14px 16px; background: #fcfdfd; }
.evidence-list { display: grid; gap: 10px; }
.evidence-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; border: 1px solid var(--ow-site-border); border-radius: 8px; padding: 10px 14px; }
.evidence-tag { font-weight: 700; color: var(--ow-site-primary); margin-right: 8px; }
a.link { color: var(--ow-site-primary); text-decoration: none; font-weight: 600; }
a.link:hover { text-decoration: underline; }
.muted { color: var(--ow-site-muted); font-size: 13px; }
footer { max-width: 980px; margin: 0 auto 36px; padding: 0 32px; color: var(--ow-site-muted); font-size: 12px; }
`;

    const decisionCards = decisions.length > 0
      ? decisions.map((d) => {
          const chosen = d.choice ? d.options.find((o) => o.id === d.choice?.optionId) : undefined;
          return `<article class="subcard">
  <div class="meta" style="justify-content:space-between;margin-bottom:6px">
    <span class="pill">${escapeHtml(d.state)}</span>
    <a class="link" href="${escapeHtml(safeSiteHref(`#/projects/${encodeURIComponent(d.id)}`))}" target="_top">Open Decision</a>
  </div>
  <h3>${escapeHtml(d.question)}</h3>
  ${d.choice ? `<p style="margin:6px 0"><strong>Chosen:</strong> ${escapeHtml(chosen?.title ?? d.choice.optionId)} · <strong>Decider:</strong> ${escapeHtml(personLabel(names, d.choice.decidedBy))} (${escapeHtml(formatDateShort(d.choice.decidedAt))})</p>` : ""}
  ${d.choice?.rationale ? `<p class="muted" style="margin:4px 0">${escapeHtml(d.choice.rationale)}</p>` : ""}
</article>`;
        }).join("\n")
      : `<p class="muted">No linked decisions recorded yet.</p>`;

    const findingsHtml = findings.length > 0
      ? `<div class="grid">${findings.slice(0, 8).map((f) => {
          const cls = f.severity === "high" ? "pill pill-alert" : f.severity === "warning" ? "pill pill-warn" : "pill";
          return `<article class="subcard"><span class="${cls}">${escapeHtml(f.severity)} · ${escapeHtml(f.kind)}</span><h3 style="margin-top:8px">${escapeHtml(f.title)}</h3><p class="muted" style="margin:0">${escapeHtml(f.summary)}</p></article>`;
        }).join("\n")}</div>`
      : `<p class="muted">No advisor findings recorded.</p>`;

    const watchesHtml = watches.length > 0
      ? `<ul class="clean" style="margin-top:12px">${watches.slice(0, 8).map((w) =>
          `<li><strong>[${escapeHtml(w.status.toUpperCase())}]</strong> ${escapeHtml(w.conditionSummary)}</li>`,
        ).join("\n")}</ul>`
      : "";

    const companionsHtml = companions.length > 0
      ? `<section class="card" data-section="companions">
  <h2>Companion Materials</h2>
  <div class="grid">
    ${companions.map((c) => `<article class="subcard">
      <span class="pill">${escapeHtml(formatLabelOf(c.format))}</span>
      <h3 style="margin-top:8px">${escapeHtml(c.title)}</h3>
      <a class="link" href="${escapeHtml(safeSiteHref(c.href))}" target="_top">Open in Workspace</a>
    </article>`).join("\n")}
  </div>
</section>`
      : "";

    const evidenceHtml = evidenceRefs.length > 0
      ? `<div class="evidence-list">${evidenceRefs.map((ref) => {
          const ver = ref.docVersion !== undefined
            ? `v${ref.docVersion}${ref.nativeRevision !== undefined ? ` / rev ${ref.nativeRevision}` : ""}`
            : ref.revision ?? "";
          return `<div class="evidence-row" data-evidence-tag="${escapeHtml(ref.tag)}">
  <div>
    <span class="evidence-tag">[${escapeHtml(ref.tag)}]</span>
    <strong>${escapeHtml(ref.label)}</strong>
    ${ver ? `<span class="pill" style="margin-left:8px">${escapeHtml(ver)}</span>` : ""}
    <span class="muted" style="margin-left:8px">${escapeHtml(ref.resource.type)}</span>
  </div>
  <a class="link" href="${escapeHtml(safeSiteHref(ref.href))}" target="_top">Inspect source &rarr;</a>
</div>`;
        }).join("\n")}</div>`
      : `<p class="muted">No evidence items attached yet.</p>`;

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header class="hero">
  <div class="hero-inner">
    <div class="eyebrow">Project Briefing · <span class="pill">${escapeHtml(goal.state)}</span></div>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">
      <span><strong>Goal:</strong> ${escapeHtml(goal.title)}</span>
      <span><strong>Owner:</strong> ${escapeHtml(personLabel(names, goal.ownerId))}</span>
      ${audience ? `<span><strong>Audience:</strong> ${escapeHtml(audience)}</span>` : ""}
      <span><strong>Generated:</strong> ${escapeHtml(formatDateShort(createdAtIso))}</span>
      <a class="link" href="${escapeHtml(safeSiteHref(`#/projects/p/${encodeURIComponent(goal.id)}`))}" target="_top">Open Goal Dashboard &rarr;</a>
    </div>
  </div>
</header>
<main>
  <section class="card" data-section="executive-summary">
    <h2>Executive Summary</h2>
    <p>${escapeHtml(narrative.executiveSummary)}</p>
    <h3>Key Highlights</h3>
    <ul class="clean">
      ${narrative.keyHighlights.map((item) => `<li>${escapeHtml(item)}</li>`).join("\n")}
    </ul>
  </section>
  <section class="card" data-section="projects">
    <h2>Linked Decisions &amp; Approvals</h2>
    <div class="grid">${decisionCards}</div>
  </section>
  <section class="card" data-section="advisor-and-watches">
    <h2>Decision Advisor &amp; Post-Decision Monitoring</h2>
    ${findingsHtml}
    ${watchesHtml}
    <h3 style="margin-top:16px">Next Steps</h3>
    <ul class="clean">
      ${narrative.nextSteps.map((step) => `<li>${escapeHtml(step)}</li>`).join("\n")}
    </ul>
  </section>
  ${companionsHtml}
  <section class="card" data-section="evidence-chain">
    <h2>Verified Decision &amp; Evidence Chain</h2>
    <p class="muted" style="margin-top:0">All citations below resolve under the visitor's live workspace permissions and open historical snapshots in read-only mode where pinned.</p>
    ${evidenceHtml}
  </section>
</main>
<footer>Open Workspace Project Report · Goal ID ${escapeHtml(goal.id)} · Generated ${escapeHtml(createdAtIso)}</footer>
</body>
</html>
`;
    return { html, css };
  }

  async function generateReport(
    context: ExecutionContext,
    input: GenerateGoalReportInput,
  ): Promise<GoalReportArtifact> {
    if (!(GOAL_REPORT_FORMATS as readonly string[]).includes(input.format)) {
      throw new WorkspaceError("invalid_input", `Unsupported report format: ${String(input.format)}`);
    }
    const registry = capabilities();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Capability registry is not available for report generation.");
    }

    // A report writes a lasting project record. Check before creating a file or calling a model.
    await goalsService.requireGoalAccess(context, input.projectId, "collect");
    const goal = await goalsService.getGoal(context, input.projectId);

    // Gather caller-authorized decisions, evidence, advisor findings, watches, and companion reports.
    const decisions: DecisionRecord[] = [];
    for (const decId of goal.decisionIds) {
      const dec = await decisionsService.getDecision(context, decId).catch(() => undefined);
      if (dec) decisions.push(dec);
    }

    const [findings, watches, existingReports] = await Promise.all([
      advisorService.listFindings(context, goal.id).catch(() => []),
      watchService.listWatches(context, goal.id).catch(() => []),
      readableReports(context, goal),
    ]);

    const userIds: string[] = [
      goal.ownerId,
      ...goal.participants.map((p) => p.userId),
      ...decisions.flatMap((d) => [d.ownerId, ...(d.choice ? [d.choice.decidedBy] : [])]),
    ];
    const names = await resolveNames(context.workspace, userIds);

    // Build canonical server-verified [E#] evidence catalog.
    const evidenceRefs: GoalReportEvidenceRef[] = [];
    const seenKeys = new Set<string>();
    const pushRef = (entry: Omit<GoalReportEvidenceRef, "tag">) => {
      const key = `${entry.resource.type}:${entry.resource.id}:${entry.revision ?? ""}:${entry.href}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      evidenceRefs.push({
        ...entry,
        tag: `E${evidenceRefs.length + 1}`,
      });
    };

    // 1. Bound goal resources (primary artifacts, OA approval requests, meetings, chat threads, policies).
    for (const binding of goal.bindings) {
      // A private communication needs an explicit handoff before it can enter a shared report.
      if (binding.communication) continue;
      let label = binding.title ?? `${binding.resource.type}:${binding.resource.id}`;
      if (binding.resource.type === "approvals.request") {
        // Live-rights check & status enrichment for OA Approval requests (fail-closed if caller cannot read).
        try {
          const req = (await registry.execute("approvals.request.get", { id: binding.resource.id }, context)) as
            | { title?: string; status?: string }
            | undefined;
          if (req?.title) {
            label = req.status ? `${req.title} (OA Approval · ${req.status})` : req.title;
          }
        } catch {
          continue;
        }
      }
      const href = bindingHref(binding);
      const hints = {
        ...parsePinnedRevisionHints(binding.pinnedRevision, binding.pinnedNativeRevision),
        ...parseHrefVersionHints(href),
      };
      pushRef({
        label,
        href,
        resource: binding.resource,
        ...(binding.pinnedRevision ? { revision: binding.pinnedRevision } : {}),
        ...(hints.nativeRevision !== undefined ? { nativeRevision: hints.nativeRevision } : {}),
        ...(hints.docVersion !== undefined ? { docVersion: hints.docVersion } : {}),
      });
    }

    // 2. Caller-readable materials & evidence items from linked decisions.
    for (const dec of decisions) {
      for (const mat of dec.materials) {
        if (mat.title === "Restricted material" && !mat.pinned) continue;
        const href = mat.pinned
          ? passageAnchorHref(
              mat.pinned.resource,
              mat.pinned.anchor,
              mat.pinned.revision ? { revision: mat.pinned.revision } : undefined,
            )
          : mat.externalRecord?.href;
        if (!href) continue;
        const resource: ResourceRef = mat.pinned?.resource ?? {
          workspace: context.workspace,
          type: "projects.decision",
          id: dec.id,
        };
        const hints = {
          ...parsePinnedRevisionHints(mat.pinned?.revision),
          ...parseHrefVersionHints(href),
        };
        pushRef({
          decisionId: dec.id,
          label: mat.title,
          href,
          resource,
          ...(mat.pinned?.revision ? { revision: mat.pinned.revision } : {}),
          ...(hints.nativeRevision !== undefined ? { nativeRevision: hints.nativeRevision } : {}),
          ...(hints.docVersion !== undefined ? { docVersion: hints.docVersion } : {}),
        });
      }

      if (evidenceService) {
        const detailed = await evidenceService.listEvidenceDetailed(context, { decisionId: dec.id }).catch(() => undefined);
        for (const item of detailed?.items ?? []) {
          if (item.supersededAt || item.assertion === "rejected" || item.metadata?.redacted === true) continue;
          const anchor = item.anchor;
          const fallbackHref = `#/projects/${encodeURIComponent(dec.id)}`;
          const href = (anchor
            ? passageAnchorHref(anchor.resource, anchor.anchor, anchor.revision ? { revision: anchor.revision } : undefined)
            : undefined) ?? fallbackHref;
          const resource: ResourceRef = anchor?.resource ?? {
            workspace: context.workspace,
            type: "projects.decision",
            id: dec.id,
          };
          const hints = {
            ...parsePinnedRevisionHints(anchor?.revision),
            ...parseHrefVersionHints(href),
          };
          pushRef({
            evidenceId: item.id,
            decisionId: dec.id,
            label: (item.summary ?? `${item.kind} evidence`).slice(0, 140),
            href,
            resource,
            ...(anchor?.revision ? { revision: anchor.revision } : {}),
            ...(hints.nativeRevision !== undefined ? { nativeRevision: hints.nativeRevision } : {}),
            ...(hints.docVersion !== undefined ? { docVersion: hints.docVersion } : {}),
          });
        }
      }
    }

    // Resolve companion reports (explicitly requested, or auto-link existing Docs/Slides into a Site).
    const requestedCompanionIds = new Set(input.companionReportIds ?? []);
    const companions = requestedCompanionIds.size > 0
      ? existingReports.filter((r) => requestedCompanionIds.has(r.id))
      : input.format === "site"
        ? existingReports.filter((r) => r.format !== "site").slice(0, 6)
        : [];
    const companionIds = companions.map((c) => c.id);

    const reportTitle = input.title?.trim() || `${goal.title} — ${formatLabelOf(input.format)}`;
    const audience = input.audience?.trim() || undefined;
    const prompt = input.prompt?.trim() || undefined;
    const createdAtMs = now();
    const createdAtIso = new Date(createdAtMs).toISOString();

    const deterministic = buildDeterministicNarrative({
      goal,
      decisions,
      findings,
      watches,
      evidenceRefs,
      names,
      audience,
      prompt,
    });
    const { narrative, usedModel } = await maybeSynthesizeWithModel(context, goal, deterministic, {
      decisions,
      findings,
      watches,
      evidenceRefs,
      names,
      audience,
      prompt,
    });

    // Materialize target artifact strictly via CapabilityRegistry with a derived child idempotencyKey
    // so calls originating from Copilot/MCP runs (which attach an outer idempotencyKey) never collide
    // with the nested `sites.project.create` / `office.document.create` invocation.
    const { idempotencyKey: outerIdempotencyKey, ...childBase } = context;
    const childContext: ExecutionContext = {
      ...childBase,
      ...(outerIdempotencyKey ? { idempotencyKey: `${outerIdempotencyKey}:report-artifact` } : {}),
    };

    let resourceType: string;
    let resourceId: string;
    let href: string;

    if (input.format === "site") {
      const { html, css } = renderBriefingSite({
        title: reportTitle,
        goal,
        narrative,
        decisions,
        findings,
        watches,
        evidenceRefs,
        companions,
        names,
        audience,
        createdAtIso,
      });
      const createdSite = await registry.execute(
        "sites.project.create",
        {
          name: reportTitle,
          files: [
            { path: "index.html", content: html, encoding: "utf8" },
            { path: "style.css", content: css, encoding: "utf8" },
          ],
        },
        childContext,
      ) as { id: string };
      resourceType = "sites.site";
      resourceId = createdSite.id;
      href = `#/sites/${encodeURIComponent(createdSite.id)}`;
    } else if (input.format === "slide") {
      const slides = renderSlideDeck({
        title: reportTitle,
        goal,
        narrative,
        decisions,
        findings,
        watches,
        evidenceRefs,
        companions,
        names,
        audience,
        createdAtIso,
      });
      const createdSlide = await registry.execute(
        "office.document.create",
        { kind: "slide", name: reportTitle, slides },
        childContext,
      ) as { id: string };
      resourceType = "drive.file";
      resourceId = createdSlide.id;
      href = `#/file/${encodeURIComponent(createdSlide.id)}`;
    } else {
      const text = renderMarkdownReport({
        title: reportTitle,
        goal,
        narrative,
        decisions,
        findings,
        watches,
        evidenceRefs,
        companions,
        names,
        audience,
        createdAtIso,
        smartdoc: input.format === "smartdoc",
      });
      const createdDoc = await registry.execute(
        "office.document.create",
        { kind: input.format, name: reportTitle, text },
        childContext,
      ) as { id: string };
      resourceType = "drive.file";
      resourceId = createdDoc.id;
      href = `#/file/${encodeURIComponent(createdDoc.id)}`;
    }

    const generatedByKind: GoalReportGeneratorKind = input.generatedByKind
      ?? (context.actor.kind === "agent" || Boolean(context.actor.agent)
        ? "secretary"
        : usedModel
          ? "model"
          : "template");

    const stored: StoredGoalReport = {
      id: `grep-${randomUUID()}`,
      workspaceId: context.workspace,
      projectId: goal.id,
      format: input.format,
      resourceType,
      resourceId,
      title: reportTitle,
      audience: audience ?? null,
      prompt: prompt ?? null,
      companionReportIdsJson: JSON.stringify(companionIds),
      evidenceRefsJson: JSON.stringify(evidenceRefs),
      generatedByKind,
      href,
      createdBy: context.actor.id,
      createdAt: createdAtMs,
    };

    await goalsRepository.insertReport(stored);
    const artifact = materializeGoalReport(stored);

    await events.publish(
      context,
      PROJECT_EVENTS.reportGenerated,
      {
        projectId: goal.id,
        reportId: artifact.id,
        format: artifact.format,
        resourceType: artifact.resource.type,
        resourceId: artifact.resource.id,
        title: artifact.title,
        evidenceCount: artifact.evidenceRefs.length,
        generatedByKind: artifact.generatedByKind,
      },
      { subject: goal.id },
    );

    return artifact;
  }

  async function readableReports(context: ExecutionContext, project: ProjectRecord): Promise<GoalReportArtifact[]> {
    const readable: GoalReportArtifact[] = [];
    for (const row of await goalsRepository.listReports(context.workspace, project.id)) {
      if (!await goalsService.canReadReport(context, row.resourceType, row.resourceId)) continue;
      const report = materializeGoalReport(row);
      if (report.createdBy !== context.actor.id) delete report.prompt;
      // A report may cite sources its reader cannot open. Return only references still visible at that revision.
      report.evidenceRefs = report.evidenceRefs.filter(ref => project.bindings.some(binding =>
        binding.resource.workspace === ref.resource.workspace && binding.resource.id === ref.resource.id &&
        binding.resource.type === ref.resource.type && binding.pinnedRevision === ref.revision &&
        binding.pinnedNativeRevision === ref.nativeRevision && !binding.communication));
      readable.push(report);
    }
    const ids = new Set(readable.map(report => report.id));
    for (const item of readable) item.companionReportIds = item.companionReportIds.filter(id => ids.has(id));
    return readable;
  }

  async function listReports(context: ExecutionContext, projectId: string): Promise<GoalReportArtifact[]> {
    return readableReports(context, await goalsService.getGoal(context, projectId));
  }

  async function reportForResource(
    context: ExecutionContext,
    resource: { workspace?: string; type: string; id: string },
  ): Promise<{ report?: GoalReportArtifact }> {
    if (resource.workspace && resource.workspace !== context.workspace) return {};
    const stored = await goalsRepository.findReportByResource(context.workspace, resource.type, resource.id);
    if (!stored) return {};
    const reports = await listReports(context, stored.projectId).catch(() => []);
    const report = reports.find(item => item.id === stored.id);
    return report ? { report } : {};
  }

  return {
    generateReport,
    listReports,
    reportForResource,
  };
}

export type GoalReportService = ReturnType<typeof createGoalReportService>;
