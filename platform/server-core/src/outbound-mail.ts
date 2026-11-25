import { token } from "./module.ts";

/*
 * Mail the workspace sends of its own accord: a link to make an account, a link to get back into one (K7). Whatever
 * sends mail for the deployment provides it; until something does, the port is absent, and every module that asks
 * says so instead of pretending a message left. Modules name the port and never the means, so the mail module or a
 * plain SMTP relay can answer it without anyone else changing.
 */
export interface OutboundMail {
  /**
   * Sends one message to one address. `text` is plain text. A message may carry a single-use link, so neither the
   * provider nor whoever calls logs its body.
   */
  send(message: OutboundMessage): Promise<void>;
}

/** One message the workspace sends. Everything but the first three was added by G7 and may be ignored by an older provider. */
export interface OutboundMessage {
  to: string;
  subject: string;
  text: string;
  /** The language the text is written in, for Content-Language (RFC 3282): the recipient's, as the message was rendered for them. */
  language?: string;
  /**
   * An iCalendar object with its iTIP method (RFC 5545, RFC 5546), sent as a `text/calendar; method=…` part beside the
   * text, as mail programs expect an invitation, a change or a cancellation.
   */
  calendar?: { method: "REQUEST" | "CANCEL" | "REPLY"; content: string };
}

export const OUTBOUND_MAIL = token<OutboundMail>("workspace.outbound-mail", "mail the workspace sends of its own accord");
