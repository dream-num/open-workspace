import type { OutboundMail, OutboundMessage } from "@open-workspace/server-core/outbound-mail";

/*
 * Where notification mail goes in a server run for the tests when no module sends the deployment's mail: kept here, in
 * memory, once the module's test fixture turns it on, so that the tests can read what each recipient was sent. Off
 * in every real server: the module reads it only when the server runs for the tests (WORKSPACE_TESTING), and never
 * where something provides OUTBOUND_MAIL.
 */
export const testOutbox: OutboundMail & { on: boolean; sent: OutboundMessage[] } = {
  on: false,
  sent: [],
  async send(message) { this.sent.push(message); },
};
