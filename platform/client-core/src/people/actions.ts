import type { ComponentType } from "react";
import type { DirectoryCard } from "@open-workspace/core/people";
import type { Recipient } from "@open-workspace/core/recipient";

/*
 * The actions and custom sections installed apps put on the person card and the group card (PEO-002, PEO-009):
 * message, mail, meet, schedule, see files shared with me; for a group, message its members, mail it, invite it.
 * Each app registers its own, so an app that is not installed or is turned off in `servicesOff` adds none. Kept apart
 * from both cards so manifests can register contributions without pulling card UI into the entry bundle.
 */

/** An action an app puts on the card. */
export interface PersonAction {
  id: string;
  /** The label, a message id of the app's catalog. */
  label: string;
  icon?: ComponentType<{ size?: number }>;
  /** Service/module id (e.g. "chat", "mail", "calendar"); hidden automatically when listed in `servicesOff`. */
  service?: string;
  /** Display order (lower first, default 50). */
  order?: number;
  /** Whether this action remains available for departed or erased former members (default false; OFF2). */
  allowDeparted?: boolean;
  /** Whether it applies to this entry: a person, a group, an agent. A person only, when absent. */
  applies?(entry: DirectoryCard): boolean;
  /** Optional async visibility check (for example, checking whether a historical 1v1 DM exists; OFF2). */
  available?(entry: DirectoryCard): Promise<boolean>;
  run(entry: DirectoryCard): void | Promise<void>;
}

/** A custom info section or badge an installed module contributes to the person or group card. */
export type PersonCardSection = {
  id: string;
  /** Service/module id; hidden automatically when listed in `servicesOff`. */
  service?: string;
  /** Display order (lower first, default 50). */
  order?: number;
  /** Whether this action remains available for departed or erased former members (default false; OFF2). */
  allowDeparted?: boolean;
  /** Whether it applies to this entry: a person, a group, an agent. A person only, when absent. */
  applies?(entry: DirectoryCard): boolean;
} & (
  | { detail?: undefined; Component: ComponentType<{ card: DirectoryCard }> }
  /** Load the detail only when the reader opens it on another person's directory card. */
  | { detail: { title: string; action: string; load: () => Promise<ComponentType<{ card: DirectoryCard }>> } }
);

/** Chat supplies the same lazy avatar to every app using the recipient picker (BRG-011). */
export type ConversationAvatarComponent = ComponentType<{
  conversation: { id: string; name: string; kind?: Recipient["conversationKind"]; avatarUrl?: string; avatarPeople?: Recipient["avatarPeople"] };
  size: number;
}>;
let avatar: (() => Promise<ConversationAvatarComponent>) | undefined;

export function registerConversationAvatar(load: () => Promise<ConversationAvatarComponent>): void {
  avatar = load;
}

export function conversationAvatar() {
  return avatar;
}

const DEFAULT_ORDER = 50;
const actions = new Map<string, PersonAction>();
const sections = new Map<string, PersonCardSection>();

const isServiceEnabled = (service: string | undefined, servicesOff?: readonly string[]) =>
  !service || !servicesOff?.includes(service);

/** Called by an app's manifest: puts its action on every card it applies to. */
export function registerPersonAction(action: PersonAction): void {
  actions.set(action.id, action);
}

/** Actions applicable to `entry`, hiding disabled services and active-only actions for departed members, ordered by `order` (default 50). */
export function personActions(entry: DirectoryCard, servicesOff?: readonly string[]): PersonAction[] {
  const departed = entry.memberState === "departed" || entry.memberState === "erased";
  return [...actions.values()]
    .filter((action) =>
      isServiceEnabled(action.service, servicesOff)
      && (!departed || action.allowDeparted === true)
      && (action.applies?.(entry) ?? entry.kind === "person"),
    )
    .sort((a, b) => (a.order ?? DEFAULT_ORDER) - (b.order ?? DEFAULT_ORDER));
}

/** Called by a module's manifest: puts a custom section on every card it applies to. */
export function registerPersonSection(section: PersonCardSection): void {
  sections.set(section.id, section);
}

/** Custom sections applicable to `entry`, hiding disabled services and active-only sections for departed members, ordered by `order` (default 50). */
export function personSections(entry: DirectoryCard, servicesOff?: readonly string[]): PersonCardSection[] {
  const departed = entry.memberState === "departed" || entry.memberState === "erased";
  return [...sections.values()]
    .filter((section) =>
      isServiceEnabled(section.service, servicesOff)
      && (!departed || section.allowDeparted === true)
      && (section.applies?.(entry) ?? entry.kind === "person"),
    )
    .sort((a, b) => (a.order ?? DEFAULT_ORDER) - (b.order ?? DEFAULT_ORDER));
}
