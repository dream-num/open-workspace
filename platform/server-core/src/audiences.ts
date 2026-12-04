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
 * - `readable` reads who is present again and answers for each resource whether every one of them may read it,
 *   asking the registered reader or the authorization service once per person, and never says who could not. The
 *   contexts it checks as are its own: the port hands out no context of a person present, so nobody acts as someone
 *   who merely is in the room.
 * - The authorization module provides it (AX2).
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
   * For each resource, whether everyone present may read it now. Pass the audience just read with `of`: who is present
   * is read again, and where the people are no longer those of the audience passed, nothing is readable for it and the
   * caller reads the audience again. Never keep, copy or queue an audience to check for later. A verdict is
   * `unreadable` for a kind of resource nobody can check; its reason is for the caller and never shown to a person.
   */
  readable(audience: Audience, resources: readonly ResourceRef[], mode?: "candidate"): Promise<AudienceVerdict[]>;
}

export const AUDIENCES = token<Audiences>("workspace.audiences", "who is present in a shared place, and what all of them may read");

/**
 * The check an answer makes immediately before it is spoken or posted (AGH-011): who is present is read now, and
 * every source the answer was made from is asked about for them. `all` holds only where the place has an audience
 * and everyone in it may read each source; an answer made from no source holds wherever there is an audience. The
 * revision says which audience that was, for whoever gives the answer in another process and checks once more.
 */
export async function readableNow(audiences: Audiences, place: ResourceRef, resources: readonly ResourceRef[]): Promise<{ all: boolean; revision?: string; verdicts: AudienceVerdict[] }> {
  const audience = await audiences.of(place);
  if (!audience) return { all: false, verdicts: [] };
  const verdicts = resources.length ? await audiences.readable(audience, resources) : [];
  return { all: verdicts.every((verdict) => verdict.readable), revision: audience.revision, verdicts };
}
