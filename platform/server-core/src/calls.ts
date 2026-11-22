import type {
  AdmissionDecision, CallMode, CallOrigin, CallPolicy, CallView, ClientKind, EndpointMode, InvitationView, JoinAnswer, ParticipantView,
} from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Calls, as the modules that start them and the ones that make records of them reach them (R1; docs/requirements-rtc-
 * meet.md, RTC-001, RTC-002, RTC-022). The RTC module provides it and keeps calls, participants and their media; Chat
 * and Meet start calls from their conversations and meetings and say who may join them; recording asks who someone
 * is in a call. None of them imports another: all name this port, as the files' modules name DOCUMENTS.
 *
 * - An origin's module registers its rules for its origin type while it starts. Whoever asks to join a call of that
 *   origin is answered by those rules, as they are at that moment, with the same `AdmissionDecision` everywhere.
 * - The origin's module has checked its own resource before it starts a call: the conversation, the meeting. RTC then
 *   runs the call by the actions of the core (platform/core/src/call.ts), down to the media.
 */

/** How a module that calls start from answers who may join them. */
export interface CallOriginRules {
  /** The origin type, starting with the module's id: `meet.meeting`, `chat.conversation`. */
  type: string;
  /** Answers someone who asks to join a call of this origin, by the origin's rules as they are now (RTC-022). */
  admit(context: ExecutionContext, origin: CallOrigin, call: CallView): Promise<AdmissionDecision>;
  /** A title for the call, when the call has none of its own: the meeting's or the conversation's name. */
  title?(workspace: string, origin: CallOrigin): Promise<string | undefined>;
}

export interface StartCall {
  origin: CallOrigin;
  mode: CallMode;
  title?: string;
  /** People to ring, by user id: members of the organization the origin's rules admit. */
  invitees?: string[];
  policy?: Partial<CallPolicy>;
  /** Makes starting the same call twice start it once (RTC-018). Default: the context's idempotency key. */
  operationId?: string;
}

export interface JoinCall {
  clientKind?: ClientKind;
  /**
   * `publish` takes the account's publishing seat, and is refused while another device holds it unless `handover`;
   * `listen` joins as a second device that only receives (RTC-013).
   */
  mode?: EndpointMode;
  handover?: boolean;
  /** An endpoint of the caller's in this call that reconnects, after a refresh: no second participant is made. */
  endpoint?: string;
}

export interface Calls {
  /** Registers the rules of an origin type, while the origin's module starts. */
  origin(rules: CallOriginRules): void;
  /**
   * Starts a call for an origin the calling module has checked, with the context's actor as its host, and rings the
   * invitees. A call of the same origin that is running already is answered instead, for a meeting.
   */
  start(context: ExecutionContext, input: StartCall): Promise<CallView>;
  /** Asks to join a call: the origin's rules decide, and an admitted caller gets an endpoint and a join grant. */
  join(context: ExecutionContext, call: string, options?: JoinCall): Promise<JoinAnswer>;
  /** The call of an origin that runs now, if one does. */
  running(workspace: string, origin: CallOrigin): Promise<CallView | undefined>;
  /** The calls an origin had, newest first: each time a meeting was held is one (RTC-009). */
  history(workspace: string, origin: CallOrigin, limit?: number): Promise<CallView[]>;
  /** A call the context takes part in or was invited to, or `undefined`. */
  get(context: ExecutionContext, call: string): Promise<CallView | undefined>;
  /** Who the context is in a call, or `undefined` when they are not in it. */
  participant(context: ExecutionContext, call: string): Promise<ParticipantView | undefined>;
  /** The invitations of a call, as its participants see them. */
  invitations(context: ExecutionContext, call: string): Promise<InvitationView[]>;
  /**
   * Asks the origin's rules again about everyone admitted to its running call, and removes whoever they no longer
   * admit, down to the media (RTC-025): a member who left a conversation, a meeting's guests turned off.
   */
  revisit(context: ExecutionContext, origin: CallOrigin): Promise<void>;
}

export const CALLS = token<Calls>("rtc.calls", "calls, their participants, admission and media");
