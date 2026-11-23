import type { EventEnvelope } from "@open-workspace/core/event";
import type { PassageSource, SourcePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/** The producer can expand a folder change to its descendants or a bulk deletion to every removed file. */
export interface IndexedSource extends PassageSource {
  events: readonly string[];
  affected(event: EventEnvelope): Promise<ResourceRef[]>;
  /** Enumerates pre-existing resources when indexing starts or a place is enabled again. */
  existing(workspace: string, after: string | undefined, limit: number): Promise<{ resources: ResourceRef[]; nextCursor?: string }>;
}

export type PassageProjection = (kind: string, snapshot: unknown) => SourcePassage[];
export interface PassageSources {
  register(type: string, source: IndexedSource): void;
  registerProjection(kinds: readonly string[], project: PassageProjection): void;
  project(kind: string, snapshot: unknown): SourcePassage[];
}

export const PASSAGE_SOURCES = token<PassageSources>("knowledge.sources", "the workspace's indexable resources and editor text projections");
