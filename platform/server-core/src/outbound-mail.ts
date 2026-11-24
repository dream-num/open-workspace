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
  send(message: { to: string; subject: string; text: string }): Promise<void>;
}

export const OUTBOUND_MAIL = token<OutboundMail>("workspace.outbound-mail", "mail the workspace sends of its own accord");
