import { WorkspaceError } from "@open-workspace/core/errors";
import type { ProcessStepDefinition } from "@open-workspace/core/process-ops";
import type {
  Ocel2Log,
  ProcessImportedCaseEvent,
} from "@open-workspace/core/process-standards";
import {
  inferOutcomeStatus,
  slugifyProcessName,
  type DerivedImportedCase,
} from "./process-standards-ocel.ts";

/*
 * Y.8 — Pure-TypeScript XES (IEEE 1849-2023) Writer & Safe XXE-Free Parser (`BP80`).
 *
 * Per `docs/standards.md` Rule 1: XES is derived directly from the same OCEL 2.0 / correlation data
 * and is never kept as a second internal model.
 *
 * Security invariants:
 *   - Explicitly rejects `<!DOCTYPE`, `<!ENTITY`, `<!ELEMENT`, `<!ATTLIST`, and non-predefined
 *     XML entity references (`&foo;`) with HTTP 400 (`WorkspaceError("invalid_input", ...)`).
 *   - Uses linear O(N) `indexOf` scanning for comment/PI stripping (zero quadratic `[\s\S]*?` regexes)
 *     and rejects unclosed `<!--` or `<?` markers.
 *   - Enforces `MAX_XML_DEPTH = 64`, forbids nested `<trace>`-in-`<trace>` and `<event>`-in-`<event>`,
 *     and rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`) using null-prototype maps.
 *   - Distinguishes IEEE 1849 `org:role` (process step role) from `org:resource` (individual actor),
 *     never leaking personal full names into `step.role` or `typicalRoles`.
 */

export const MAX_XML_BYTES = 10 * 1024 * 1024;
export const MAX_XML_DEPTH = 64;
export const MAX_XES_TRACES = 20_000;
export const MAX_XES_EVENTS = 50_000;

const FORBIDDEN_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;
const ENTITY_REF_RE = /&([A-Za-z_][A-Za-z0-9._-]*|#\d+|#x[0-9a-fA-F]+);/g;
const ALLOWED_NAMED_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"]);
const XML_INVALID_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
export const FORBIDDEN_XML_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Rejects DTD / XXE / entity expansion payloads before any XML tokenization occurs. */
export function assertSafeXmlInput(xml: string, formatLabel: string): void {
  const bytes = Buffer.byteLength(xml, "utf8");
  if (bytes === 0) {
    throw new WorkspaceError("invalid_input", `${formatLabel} XML payload is empty.`);
  }
  if (bytes > MAX_XML_BYTES) {
    throw new WorkspaceError("invalid_input", `${formatLabel} XML payload exceeds the ${MAX_XML_BYTES}-byte limit.`);
  }
  if (FORBIDDEN_DTD_RE.test(xml)) {
    throw new WorkspaceError(
      "invalid_input",
      `${formatLabel} XML rejected: DTD and ENTITY declarations (<!DOCTYPE / <!ENTITY) are forbidden for security (XXE protection).`,
    );
  }
  ENTITY_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENTITY_REF_RE.exec(xml)) !== null) {
    const ref = match[1]!;
    if (ref.startsWith("#")) continue;
    if (!ALLOWED_NAMED_ENTITIES.has(ref)) {
      throw new WorkspaceError(
        "invalid_input",
        `${formatLabel} XML rejected: custom entity reference "&${ref};" is forbidden for security (entity-expansion protection).`,
      );
    }
  }
}

/**
 * Strips XML comments (`<!-- ... -->`) and processing instructions (`<? ... ?>`) in strict linear O(N) time
 * using `indexOf` scanning (preventing quadratic O(N²) ReDoS). Rejects unclosed `<!--` or `<?`.
 */
export function stripXmlCommentsAndPis(xml: string, formatLabel: string): string {
  const out: string[] = [];
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const nextComment = xml.indexOf("<!--", i);
    const nextPi = xml.indexOf("<?", i);
    let next = -1;
    let isComment = false;
    if (nextComment !== -1 && (nextPi === -1 || nextComment < nextPi)) {
      next = nextComment;
      isComment = true;
    } else if (nextPi !== -1) {
      next = nextPi;
      isComment = false;
    }
    if (next === -1) {
      out.push(xml.slice(i));
      break;
    }
    if (next > i) out.push(xml.slice(i, next));
    if (isComment) {
      const end = xml.indexOf("-->", next + 4);
      if (end === -1) {
        throw new WorkspaceError("invalid_input", `${formatLabel} XML rejected: unclosed comment (<!--).`);
      }
      i = end + 3;
    } else {
      const end = xml.indexOf("?>", next + 2);
      if (end === -1) {
        throw new WorkspaceError("invalid_input", `${formatLabel} XML rejected: unclosed processing instruction (<?).`);
      }
      i = end + 2;
    }
  }
  return out.join("");
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(XML_INVALID_CTRL_RE, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function decodeXmlEntities(text: string): string {
  return text.replace(ENTITY_REF_RE, (_full, ref: string) => {
    if (ref === "amp") return "&";
    if (ref === "lt") return "<";
    if (ref === "gt") return ">";
    if (ref === "quot") return '"';
    if (ref === "apos") return "'";
    if (ref.startsWith("#x") || ref.startsWith("#X")) {
      const cp = Number.parseInt(ref.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    if (ref.startsWith("#")) {
      const cp = Number.parseInt(ref.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    return "";
  });
}

export function parseXmlAttributes(attrSource: string): Record<string, string> {
  const attrs = Object.create(null) as Record<string, string>;
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrSource)) !== null) {
    const key = match[1]!;
    if (FORBIDDEN_XML_KEYS.has(key)) {
      throw new WorkspaceError("invalid_input", `XML attribute name "${key}" is forbidden.`);
    }
    const rawVal = match[2] ?? match[3] ?? "";
    attrs[key] = decodeXmlEntities(rawVal);
  }
  return attrs;
}

// ---------------------------------------------------------------------------
// XES (IEEE 1849-2023) Export derived from OCEL 2.0
// ---------------------------------------------------------------------------

export function exportOcel2ToXes(log: Ocel2Log, logName: string): { xml: string; traceCount: number; eventCount: number } {
  const objById = new Map(log.objects.map((o) => [o.id, o]));
  const traces = new Map<string, Array<{
    id: string;
    activity: string;
    time: string;
    resource?: string;
    role?: string;
    lifecycle: string;
    extra: Array<{ key: string; value: string }>;
  }>>();
  const traceOutcomes = new Map<string, string>();

  for (const ev of log.events) {
    const attrMap = new Map<string, string>();
    for (const a of ev.attributes ?? []) attrMap.set(a.name, a.value);

    const caseRel = (ev.relationships ?? []).find((r) => objById.get(r.objectId)?.type.toLowerCase() === "case")
      ?? (ev.relationships ?? []).find((r) => objById.get(r.objectId)?.type.toLowerCase() === "decision")
      ?? (ev.relationships ?? [])[0];
    const traceKey = attrMap.get("correlation_id") ?? caseRel?.objectId ?? "case:default";

    const resource = attrMap.get("org:resource") ?? attrMap.get("actor");
    const role = attrMap.get("org:role") ?? attrMap.get("role");
    const lifecycle = attrMap.get("lifecycle:transition") ?? "complete";
    const outcome = attrMap.get("outcome_status") ?? attrMap.get("graded_outcome") ?? attrMap.get("outcome");
    if (outcome) traceOutcomes.set(traceKey, outcome);

    const extra: Array<{ key: string; value: string }> = [];
    for (const [k, v] of attrMap.entries()) {
      if (k === "org:resource" || k === "org:role" || k === "lifecycle:transition") continue;
      extra.push({ key: k, value: v });
    }

    const list = traces.get(traceKey) ?? [];
    list.push({
      id: ev.id,
      activity: ev.type,
      time: ev.time,
      ...(resource ? { resource } : {}),
      ...(role ? { role } : {}),
      lifecycle,
      extra,
    });
    traces.set(traceKey, list);
  }

  for (const [traceKey] of traces) {
    if (traceOutcomes.has(traceKey)) continue;
    const obj = objById.get(traceKey);
    const attr = obj?.attributes?.find((a) => a.name === "outcome_status" || a.name === "gradedOutcome");
    if (attr?.value) traceOutcomes.set(traceKey, attr.value);
  }

  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<log xes.version="1849-2023" xes.features="nested-attributes" xmlns="http://www.xes-standard.org/">`,
    `  <extension name="Concept" prefix="concept" uri="http://www.xes-standard.org/concept.xesext"/>`,
    `  <extension name="Time" prefix="time" uri="http://www.xes-standard.org/time.xesext"/>`,
    `  <extension name="Organizational" prefix="org" uri="http://www.xes-standard.org/org.xesext"/>`,
    `  <extension name="Lifecycle" prefix="lifecycle" uri="http://www.xes-standard.org/lifecycle.xesext"/>`,
    `  <string key="concept:name" value="${escapeXmlAttr(logName)}"/>`,
  ];

  let eventCount = 0;
  for (const [traceKey, evs] of traces.entries()) {
    evs.sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id));
    lines.push(`  <trace>`);
    lines.push(`    <string key="concept:name" value="${escapeXmlAttr(traceKey)}"/>`);
    const outcome = traceOutcomes.get(traceKey);
    if (outcome) {
      lines.push(`    <string key="ow:outcome_status" value="${escapeXmlAttr(outcome)}"/>`);
    }
    for (const ev of evs) {
      eventCount += 1;
      lines.push(`    <event>`);
      lines.push(`      <string key="concept:name" value="${escapeXmlAttr(ev.activity)}"/>`);
      lines.push(`      <date key="time:timestamp" value="${escapeXmlAttr(ev.time)}"/>`);
      if (ev.resource) {
        lines.push(`      <string key="org:resource" value="${escapeXmlAttr(ev.resource)}"/>`);
      }
      if (ev.role) {
        lines.push(`      <string key="org:role" value="${escapeXmlAttr(ev.role)}"/>`);
      }
      lines.push(`      <string key="lifecycle:transition" value="${escapeXmlAttr(ev.lifecycle)}"/>`);
      lines.push(`      <string key="ow:event_id" value="${escapeXmlAttr(ev.id)}"/>`);
      for (const kv of ev.extra) {
        lines.push(`      <string key="${escapeXmlAttr(kv.key)}" value="${escapeXmlAttr(kv.value)}"/>`);
      }
      lines.push(`    </event>`);
    }
    lines.push(`  </trace>`);
  }

  lines.push(`</log>`);
  return { xml: lines.join("\n"), traceCount: traces.size, eventCount };
}

// ---------------------------------------------------------------------------
// XES (IEEE 1849) Safe Linear Pure-TS Parser
// ---------------------------------------------------------------------------

export function parseXesXml(xml: string): {
  logName: string;
  cases: DerivedImportedCase[];
  steps: ProcessStepDefinition[];
  eventCount: number;
  warnings: string[];
} {
  assertSafeXmlInput(xml, "XES");

  const stripped = stripXmlCommentsAndPis(xml, "XES");
  if (!/<(?:[A-Za-z_][\w.-]*:)?log\b/i.test(stripped)) {
    throw new WorkspaceError("invalid_input", "XES XML must contain a <log> root element.");
  }

  const warnings: string[] = [];
  let logName = "Imported XES Process";
  const cases: DerivedImportedCase[] = [];
  const stepMap = new Map<string, { id: string; name: string; role?: string; transitions: Set<string>; durations: number[] }>();
  let totalEvents = 0;

  type Frame =
    | { kind: "log" }
    | { kind: "trace"; attrs: Record<string, string>; events: ProcessImportedCaseEvent[] }
    | { kind: "event"; attrs: Record<string, string> }
    | { kind: "other"; tag: string };

  const stack: Frame[] = [];
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>/g;
  let match: RegExpExecArray | null;

  const hasFrameKind = (kind: Frame["kind"]): boolean => stack.some((f) => f.kind === kind);

  while ((match = tagRe.exec(stripped)) !== null) {
    const isClose = match[1] === "/";
    const rawTag = match[2]!;
    const localTag = rawTag.includes(":") ? rawTag.split(":").pop()! : rawTag;
    const attrText = match[3] ?? "";
    const isSelfClose = match[4] === "/";

    if (isClose) {
      const top = stack[stack.length - 1];
      if (!top) continue;
      if (localTag === "event" && top.kind === "event") {
        stack.pop();
        const traceFrame = stack[stack.length - 1];
        if (traceFrame && traceFrame.kind === "trace") {
          const activity = top.attrs["concept:name"]?.trim();
          const rawTime = top.attrs["time:timestamp"]?.trim();
          if (!activity) {
            warnings.push("Skipped XES <event> without concept:name.");
            continue;
          }
          const parsedTime = rawTime && Number.isFinite(Date.parse(rawTime))
            ? new Date(Date.parse(rawTime)).toISOString()
            : new Date(0).toISOString();
          const resource = top.attrs["org:resource"]?.trim();
          const lifecycle = top.attrs["lifecycle:transition"]?.trim();
          totalEvents += 1;
          if (totalEvents > MAX_XES_EVENTS) {
            throw new WorkspaceError("invalid_input", `XES XML exceeds maximum of ${MAX_XES_EVENTS} events.`);
          }
          const cleanAttrs: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(top.attrs)) {
            if (!FORBIDDEN_XML_KEYS.has(k)) cleanAttrs[k] = v;
          }
          traceFrame.events.push({
            id: top.attrs["ow:event_id"] ?? `xes-ev-${totalEvents}`,
            activity,
            time: parsedTime,
            ...(resource ? { actor: resource, resource } : {}),
            ...(lifecycle ? { lifecycle } : {}),
            attributes: cleanAttrs,
          });
        }
      } else if (localTag === "trace" && top.kind === "trace") {
        stack.pop();
        if (cases.length >= MAX_XES_TRACES) {
          throw new WorkspaceError("invalid_input", `XES XML exceeds maximum of ${MAX_XES_TRACES} traces.`);
        }
        const caseKey = top.attrs["concept:name"]?.trim() || `trace-${cases.length + 1}`;
        const sorted = [...top.events].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
        // Store IEEE 1849 `org:role` values (never personal `org:resource` names!) on `actors` for role summaries
        // while keeping `org:resource` on each event.
        const roles = [...new Set(
          sorted
            .map((e) => (typeof e.attributes?.["org:role"] === "string" ? e.attributes["org:role"].trim() : ""))
            .filter(Boolean),
        )];
        const timestamps = sorted.map((e) => Date.parse(e.time)).filter((t) => Number.isFinite(t));
        const explicitOutcome = top.attrs["ow:outcome_status"] ?? top.attrs["outcome_status"] ?? top.attrs["outcome"];
        const departmentId = top.attrs["ow:department_id"] ?? top.attrs["department_id"] ?? top.attrs["org:group"];
        const outcomeStatus = inferOutcomeStatus(explicitOutcome);

        const decisionIds = new Set<string>();
        const traceDec = top.attrs["ow:decision_id"] ?? top.attrs["decision_id"] ?? top.attrs["decisionId"];
        if (traceDec?.trim()) decisionIds.add(traceDec.trim());
        for (const ev of sorted) {
          const evDec = ev.attributes?.["ow:decision_id"] ?? ev.attributes?.["decision_id"] ?? ev.attributes?.["decisionId"];
          if (typeof evDec === "string" && evDec.trim()) decisionIds.add(evDec.trim());
        }

        for (let i = 0; i < sorted.length; i++) {
          const ev = sorted[i]!;
          const stepId = slugifyProcessName(ev.activity);
          // IEEE 1849: ONLY `org:role` populates `step.role`; NEVER leak `org:resource` personal names into `step.role`!
          const stepRole = typeof ev.attributes?.["org:role"] === "string" && ev.attributes["org:role"].trim()
            ? ev.attributes["org:role"].trim()
            : undefined;
          const existing = stepMap.get(stepId) ?? {
            id: stepId,
            name: ev.activity,
            ...(stepRole ? { role: stepRole } : {}),
            transitions: new Set<string>(),
            durations: [],
          };
          if (!existing.role && stepRole) existing.role = stepRole;
          if (i + 1 < sorted.length) {
            const nextEv = sorted[i + 1]!;
            const nextId = slugifyProcessName(nextEv.activity);
            if (nextId !== stepId) existing.transitions.add(nextId);
            const dt = Date.parse(nextEv.time) - Date.parse(ev.time);
            if (Number.isFinite(dt) && dt >= 0) existing.durations.push(dt);
          }
          stepMap.set(stepId, existing);
        }

        const cleanTraceAttrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(top.attrs)) {
          if (!FORBIDDEN_XML_KEYS.has(k)) cleanTraceAttrs[k] = v;
        }
        const allDecisionIds = [...decisionIds];

        cases.push({
          caseKey,
          events: sorted,
          objects: [{ id: `case:${caseKey}`, type: "Case", ontologyType: "Case" }],
          outcomeStatus,
          ...(timestamps.length ? { startedAt: Math.min(...timestamps), endedAt: Math.max(...timestamps) } : {}),
          actors: roles,
          ...(departmentId ? { departmentId } : {}),
          metadata: {
            sourceFormat: "xes",
            traceAttributes: cleanTraceAttrs,
            ...(allDecisionIds.length ? { decisionId: allDecisionIds[0], decisionIds: allDecisionIds } : {}),
          },
        });
      } else if (localTag === "log" && top.kind === "log") {
        stack.pop();
      } else if (top.kind === "other" && top.tag === localTag) {
        stack.pop();
      }
      continue;
    }

    if (localTag === "trace") {
      if (hasFrameKind("trace")) {
        throw new WorkspaceError("invalid_input", "XES XML rejected: nested <trace> inside <trace> is forbidden.");
      }
      if (!isSelfClose) {
        if (stack.length + 1 > MAX_XML_DEPTH) {
          throw new WorkspaceError("invalid_input", `XES XML exceeds maximum nesting depth of ${MAX_XML_DEPTH}.`);
        }
        stack.push({ kind: "trace", attrs: Object.create(null) as Record<string, string>, events: [] });
      }
      continue;
    }
    if (localTag === "event") {
      if (hasFrameKind("event")) {
        throw new WorkspaceError("invalid_input", "XES XML rejected: nested <event> inside <event> is forbidden.");
      }
      if (!isSelfClose) {
        if (stack.length + 1 > MAX_XML_DEPTH) {
          throw new WorkspaceError("invalid_input", `XES XML exceeds maximum nesting depth of ${MAX_XML_DEPTH}.`);
        }
        stack.push({ kind: "event", attrs: Object.create(null) as Record<string, string> });
      }
      continue;
    }
    if (localTag === "log") {
      if (!isSelfClose) {
        if (stack.length + 1 > MAX_XML_DEPTH) {
          throw new WorkspaceError("invalid_input", `XES XML exceeds maximum nesting depth of ${MAX_XML_DEPTH}.`);
        }
        stack.push({ kind: "log" });
      }
      continue;
    }

    // Typed XES attribute elements (`<string key="..." value="..."/>`, `<date .../>`, `<int .../>`, etc.)
    if (
      localTag === "string"
      || localTag === "date"
      || localTag === "int"
      || localTag === "float"
      || localTag === "boolean"
      || localTag === "id"
    ) {
      const attrs = parseXmlAttributes(attrText);
      const k = attrs.key;
      const v = attrs.value;
      if (k !== undefined && FORBIDDEN_XML_KEYS.has(k)) {
        throw new WorkspaceError("invalid_input", `XES attribute key "${k}" is forbidden.`);
      }
      if (k !== undefined && v !== undefined) {
        const top = stack[stack.length - 1];
        if (top) {
          if (top.kind === "log" && k === "concept:name" && v.trim()) {
            logName = v.trim();
          } else if (top.kind === "trace" || top.kind === "event") {
            top.attrs[k] = v;
          }
        }
      }
      if (!isSelfClose) {
        if (stack.length + 1 > MAX_XML_DEPTH) {
          throw new WorkspaceError("invalid_input", `XES XML exceeds maximum nesting depth of ${MAX_XML_DEPTH}.`);
        }
        stack.push({ kind: "other", tag: localTag });
      }
      continue;
    }

    if (!isSelfClose) {
      if (stack.length + 1 > MAX_XML_DEPTH) {
        throw new WorkspaceError("invalid_input", `XES XML exceeds maximum nesting depth of ${MAX_XML_DEPTH}.`);
      }
      stack.push({ kind: "other", tag: localTag });
    }
  }

  const steps: ProcessStepDefinition[] = [...stepMap.values()].map((s) => ({
    id: s.id,
    name: s.name,
    app: "xes",
    ...(s.role ? { role: s.role } : {}),
    ...(s.durations.length
      ? { avgDurationMs: Math.round(s.durations.reduce((sum, v) => sum + v, 0) / s.durations.length) }
      : {}),
    transitionsTo: [...s.transitions],
  }));

  return {
    logName,
    cases,
    steps,
    eventCount: totalEvents,
    warnings,
  };
}
