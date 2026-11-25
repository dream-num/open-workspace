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

/**
 * A stand-in for an organization's own mail server, which the module's test fixture offers in a server run for the
 * tests (K3): off until the fixture turns it on, it keeps what it is handed and names the records a server would.
 */
export const testServer = {
  ready: false,
  sent: [] as (OutboundMessage & { from: { address: string; name?: string } })[],
};
