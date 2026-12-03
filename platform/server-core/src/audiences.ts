import type { Audience, AudiencePlaceType, AudienceVerdict } from "@open-workspace/core/audience";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * Audiences (AX2; docs/design/agent-host.md, section 9): who is present in a shared place, and whether every one of
 * them may read a source. The module that owns a place registers how its people are listed, RTC for a call and Chat
 * for a conversation; the module that owns a kind of source registers how one person's reading is checked where the
 * authorization service does not resolve it; Knowledge's answers and Copilot's runs in a shared place ask. None of
 * them imports another.
 *
 * - `of` reads the people present now. An agent in the place is not among them.
 * - `readable` answers for each resource whether every principal may read it, asking the authorization service or
 *   the registered reader once per principal, and never says who could not.
 * - Nothing here is provided yet: the platform's part is package AX2.
 */

export interface AudienceSource {
  /** The place type it answers for. */
  place: AudiencePlaceType;
  /** The people present in the place now, or `undefined` when the place is not there. */
  present(workspace: string, place: string): Promise<Audience | undefined>;
}

/** How one person's reading of a kind of resource is checked, by the module that owns the kind. */
export interface AudienceReader {
  /** The resource type, `<module>.<type>`. */
  type: string;
  /**
   * Whether the person in `context` may read each resource now, in the order given. `candidate` asks the cheaper
   * check a source offers before its text is opened; whatever is used is given the full check.
   */
  reads(context: ExecutionContext, resources: readonly ResourceRef[], mode?: "candidate"): Promise<readonly boolean[]>;
}

export interface Audiences {
  register(source: AudienceSource): void;
  registerReader(reader: AudienceReader): void;
  /** The audience of a place now, or `undefined` for a place nobody answers for or that is gone. */
  of(place: ResourceRef): Promise<Audience | undefined>;
  /**
   * For each resource, whether everyone in the audience may read it. Pass the audience read before, so that a whole
   * answer is checked against one audience; a verdict is `unreadable` for a kind of resource nobody can check.
   */
  readable(audience: Audience, resources: readonly ResourceRef[], mode?: "candidate"): Promise<AudienceVerdict[]>;
  /** The contexts the principals are checked as: each a person reading, with their role now and nothing more. */
  readers(audience: Audience, cause: Pick<ExecutionContext, "requestId" | "channel">): ExecutionContext[];
}

export const AUDIENCES = token<Audiences>("workspace.audiences", "who is present in a shared place, and what all of them may read");
