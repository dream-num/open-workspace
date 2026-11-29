import type { GrantItem } from "@open-workspace/core/grant";
import type { WorkspaceRole } from "@open-workspace/core/organization";

/*
 * Whether the people a call reaches are within the audience a grant item is limited to (AGP-020, AGP-025): "only
 * inside the organization", or given recipients. The pipeline asks before it lets such an item cover a call; where
 * the recipients of a call cannot be told from its input, the answer is no and the item does not apply.
 *
 * The capabilities whose input names its recipients are listed here, as temporary bindings like the targets beside
 * them (service.ts): a capability has no way yet to declare which of its inputs are recipients.
 */

type Audience = NonNullable<GrantItem["audience"]>;
type Input = Record<string, unknown>;

/** The members a call names by id, where the call reaches exactly those: Calendar invites the attendees given. */
function namedMembers(capability: string, input: Input): string[] | undefined {
  if (capability === "rtc.hand.lower" && Array.isArray(input.hands) && input.hands.length) {
    const users = input.hands.map(hand => hand?.user);
    return users.every(user => typeof user === "string") ? users : undefined;
  }
  // Calendar creates invitations for precisely these member IDs. Updates can also notify earlier guests.
  if (capability !== "calendar.event.create" || !Array.isArray(input.attendees) || !input.attendees.length) return;
  return input.attendees.every(id => typeof id === "string") ? input.attendees as string[] : undefined;
}

const plain = (address: unknown) => typeof address === "string" && /^[^\s<>,;"]+@[^\s<>,;"]+$/.test(address.trim()) ? address.trim().toLowerCase() : undefined;

/**
 * The addresses a mail goes to, where the call names every one of them: a new message and a forward name them in
 * `to`, `cc` and `bcc`; a reply does only when `to` replaces the recipients it would take from the message and it is
 * not a reply to all. A draft's recipients are kept with the draft, and are not known here.
 */
export function namedAddresses(capability: string, input: Input): string[] | undefined {
  const names = capability === "mail.message.send" || capability === "mail.message.forward"
    || (capability === "mail.message.reply" && Array.isArray(input.to) && input.to.length > 0 && input.all !== true);
  if (!names) return;
  const found: string[] = [];
  for (const field of ["to", "cc", "bcc"]) {
    const given = input[field];
    if (given === undefined) continue;
    if (!Array.isArray(given)) return;
    for (const entry of given) {
      const address = plain(entry);
      // An entry that is not one plain address could hide a second recipient: unknown is a refusal.
      if (!address) return;
      found.push(address);
    }
  }
  return found.length ? found : undefined;
}

/**
 * Whether every recipient of the call is within the audience. `roles` answers the organization roles of members by
 * id. Mail's recipients are addresses: given recipients are compared address by address; "inside the organization"
 * holds when `addressRoles`, the organization's answer of whose addresses they are, names every one as an active
 * member's who is not a guest. Without that answer, or with one outsider among them, the item does not cover the call.
 */
export async function withinAudience(capability: string, input: Input, audience: Audience,
  roles: ((ids: string[]) => Promise<Map<string, WorkspaceRole> | undefined>) | undefined,
  addressRoles?: (addresses: string[]) => Promise<Map<string, WorkspaceRole> | undefined>): Promise<boolean> {
  const members = namedMembers(capability, input);
  if (members) {
    const found = await roles?.(members);
    return Boolean(found) && members.every(id => found!.has(id) && (audience === "organization" ? found!.get(id) !== "guest" : audience.includes(id)));
  }
  const addresses = namedAddresses(capability, input);
  if (!addresses) return false;
  if (audience === "organization") {
    const found = await addressRoles?.(addresses);
    return Boolean(found) && addresses.every(address => found!.has(address) && found!.get(address) !== "guest");
  }
  const allowed = new Set(audience.map(entry => entry.trim().toLowerCase()));
  return addresses.every(address => allowed.has(address));
}
