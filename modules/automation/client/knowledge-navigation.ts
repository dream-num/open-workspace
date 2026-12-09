import { callCapability } from "@open-workspace/client-core/capabilities";
import { knowledgeCapabilities, type KnowledgePassage, type PassageAnchor } from "@open-workspace/core/knowledge";

/*
 * Flows passage navigation for canonical `outsideRecord` anchors (BP78; Z.17 E.8, E.9).
 * Builds and parses deep links opening the External Record Reference detail view directly on
 * the cited external connection, record ID, and optional field (`#/flows/external-ref?connection=<id>&record=<id>&field=<f>&anchor=1`).
 */

export type OutsideRecordAnchor = Extract<PassageAnchor, { kind: "outsideRecord" }>;

export interface OutsideRecordAnchorTarget {
  connectionId: string;
  recordId: string;
  field?: string;
  revision?: string;
  passageId?: string;
  anchor: boolean;
}

/**
 * Builds an internal hash href opening the External Record Reference view on the cited
 * outside connection, record ID, and optional field with GM3 anchor highlighting enabled (Z.17 E.8, E.9).
 */
export function outsideRecordAnchorHref(
  anchor: OutsideRecordAnchor,
  options?: { revision?: string; passageId?: string },
): string {
  const params = new URLSearchParams();
  params.set("connection", anchor.connectionId);
  params.set("record", anchor.recordId);
  if (anchor.field?.trim()) params.set("field", anchor.field.trim());
  if (options?.passageId?.trim()) params.set("passage", options.passageId.trim());
  if (options?.revision?.trim()) params.set("revision", options.revision.trim());
  params.set("anchor", "1");
  return `#/flows/external-ref?${params.toString()}`;
}

/** Navigates directly to an `outsideRecord` anchor in Flows and returns its internal hash href. */
export function openOutsideRecordAnchor(
  anchor: OutsideRecordAnchor,
  options?: { revision?: string; passageId?: string },
): string {
  const href = outsideRecordAnchorHref(anchor, options);
  if (typeof location !== "undefined") {
    location.hash = href;
  }
  return href;
}

/**
 * Parses Flows external reference routes for `outsideRecord` anchor navigation:
 *   `#/flows/external-ref?connection=<connId>&record=<recId>&field=<field>&revision=<rev>&anchor=1`
 */
export function parseOutsideRecordAnchorRoute(route: string): OutsideRecordAnchorTarget | undefined {
  const normalized = route.replace(/^#/, "");
  const [rawPath, rawQuery = ""] = normalized.split("?", 2);
  const parts = rawPath.split("/").filter(Boolean);
  if (parts[0] !== "flows" || parts[1] !== "external-ref") return undefined;

  const params = new URLSearchParams(rawQuery);
  const connectionId = params.get("connection")?.trim() || undefined;
  const recordId = params.get("record")?.trim() || undefined;
  if (!connectionId || !recordId) return undefined;

  const field = params.get("field")?.trim() || undefined;
  const revision = params.get("revision")?.trim() || undefined;
  const passageId = params.get("passage")?.trim() || undefined;
  const anchor = params.get("anchor") === "1" || Boolean(field) || Boolean(passageId);

  return {
    connectionId,
    recordId,
    ...(field ? { field } : {}),
    ...(revision ? { revision } : {}),
    ...(passageId ? { passageId } : {}),
    anchor,
  };
}

/** Resolves an opaque Knowledge passage ID for an `outsideRecord` anchor under live caller permissions. */
export async function resolveOutsideRecordPassageTarget(
  target: OutsideRecordAnchorTarget,
): Promise<OutsideRecordAnchorTarget> {
  if (!target.passageId || target.field) {
    return target;
  }
  try {
    const passage = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id: target.passageId });
    if (passage.anchor.kind === "outsideRecord") {
      return {
        ...target,
        connectionId: passage.anchor.connectionId,
        recordId: passage.anchor.recordId,
        ...(passage.anchor.field ? { field: passage.anchor.field } : {}),
        ...(passage.revision ? { revision: target.revision ?? passage.revision } : {}),
        anchor: true,
      };
    }
  } catch {
    // Live externalRef.resolveAnchor enforces and surfaces restricted/unavailable cleanly.
  }
  return target;
}
