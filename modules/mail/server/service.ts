import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  isTestAddress, MAIL_TEST_COMMAND, MAIL_TEST_DOMAIN, MAIL_TEST_PEOPLE, mailAbilities,
  type MailAbilityState, type MailCheck, type MailConnectionTest, type Mailbox, type MailOverview, type MailStatus,
} from "@open-workspace/mail-contracts";
import type { Events } from "@open-workspace/server-core/events";
import type { StalwartClient, stalwartProvider } from "./providers/stalwart.ts";
import type { MailSettings } from "./settings.ts";

/*
 * What Mail does in E1 (MAIL-001 to MAIL-004, MAIL-010, MAIL-011): says how the organization's mail stands, shows its
 * administrators the instance with its domains and accounts, tests the connection, and lists the mailboxes a person may
 * use. In test mode the test sends a message from Alice to Bob and one outside the demonstration domain, which the
 * instance must refuse (MAT-01). Web Mail, sending once and the stored bindings come with E2.
 */

/** Where the test sends to check that mail leaves no further than the demonstration domain: `.invalid` never resolves. */
export const OUTSIDE_ADDRESS = "check@outside.invalid";
/** How long a message from Alice may take to reach Bob: MAIL-091's five seconds. */
const ARRIVAL_MS = 5_000;

export function createMail(deps: {
  settings: MailSettings;
  provider: ReturnType<typeof stalwartProvider>;
  events?: Events;
  wait?: (ms: number) => Promise<void>;
}) {
  const { settings, provider } = deps;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  function abilities(on: boolean): MailAbilityState[] {
    return mailAbilities.map((ability) => on && provider.abilities[ability]
      ? { ability, available: true }
      : { ability, available: false, reason: on ? "Stalwart does not offer it." : "The organization's mail server is not set up or does not answer." });
  }

  async function status(context: ExecutionContext): Promise<MailStatus> {
    const selfHosted = await settings.selfHosted(context.workspace);
    const mode = await settings.mode(context.workspace);
    if (mode === "off") {
      return {
        selfHosted, mode, configured: false, ready: false, abilities: abilities(false),
        reason: selfHosted ? "The organization has no mail server. An administrator sets one in Admin › Apps › Mail." : "This deployment does not offer self-hosted mail.",
      };
    }
    const state = await provider.state(context.workspace);
    return { selfHosted, mode, configured: state.configured, ready: state.ready, ...(state.reason ? { reason: state.reason } : {}), provider: "stalwart", abilities: abilities(state.ready) };
  }

  /** The demonstration mailboxes, Alice first, as the instance holds them. */
  async function testMailboxes(client: StalwartClient) {
    const order = MAIL_TEST_PEOPLE.map((person) => `${person.local}@${MAIL_TEST_DOMAIN}`);
    const rank = (address: string) => order.includes(address) ? order.indexOf(address) : order.length;
    return (await client.accounts()).filter((account) => isTestAddress(account.address))
      .sort((left, right) => rank(left.address) - rank(right.address) || left.address.localeCompare(right.address))
      .map((account) => ({ address: account.address, name: MAIL_TEST_PEOPLE.find((person) => `${person.local}@${MAIL_TEST_DOMAIN}` === account.address)?.name ?? account.name }));
  }

  return {
    status,

    async overview(context: ExecutionContext): Promise<MailOverview> {
      const current = await status(context);
      const address = current.mode === "off" ? undefined : await settings.address(context.workspace);
      const overview: MailOverview = { ...current, ...(address ? { address } : {}), domains: [], accounts: 0, testMailboxes: [], testCommand: MAIL_TEST_COMMAND };
      if (!current.ready) return overview;
      const client = await provider.client(context.workspace);
      const [domains, accounts] = await Promise.all([client.domains(), client.accounts()]);
      overview.domains = domains.map((domain) => domain.name).sort();
      overview.accounts = accounts.length;
      if (current.mode === "test") overview.testMailboxes = await testMailboxes(client);
      return overview;
    },

    /**
     * The mailboxes the caller may use (MAIL-022). Until E2 keeps bindings, the only ones are the local test's: the
     * deployment's administrator who set it up on this machine has Alice and Bob bound, Alice first (MAIL-011).
     */
    async mailboxes(context: ExecutionContext): Promise<Mailbox[]> {
      if (await settings.mode(context.workspace) !== "test" || !(administers(context.role) || context.scopes.includes("admin"))) return [];
      const client = await provider.client(context.workspace);
      return (await testMailboxes(client)).map(({ address, name }) => ({
        address, name, provider: "stalwart" as const, kind: "personal" as const, rights: { read: true, sendAs: true, manage: true },
      }));
    },

    async testConnection(context: ExecutionContext): Promise<MailConnectionTest> {
      const mode = await settings.mode(context.workspace);
      if (mode === "off") throw new WorkspaceError("not_configured", "The organization has no mail server to test. Set one up first: run `open-workspace add mail --test`, or connect an instance below.");
      const checks: MailCheck[] = [];
      const step = async (name: MailCheck["step"], work: () => Promise<string | undefined>) => {
        try {
          const detail = await work();
          checks.push({ step: name, ok: true, ...(detail ? { detail } : {}) });
          return true;
        } catch (error) {
          checks.push({ step: name, ok: false, detail: (error as Error).message });
          return false;
        }
      };
      let client: StalwartClient | undefined;
      const reached = await step("session", async () => {
        client = await provider.client(context.workspace);
        const domains = await client.domains();
        return `${domains.length} ${domains.length === 1 ? "domain" : "domains"}`;
      });
      if (reached && client && mode === "test") {
        const instance = client;
        const [alice, bob] = MAIL_TEST_PEOPLE.map((person) => `${person.local}@${MAIL_TEST_DOMAIN}`);
        const domainsOk = await step("domains", async () => {
          const domains = (await instance.domains()).map((domain) => domain.name);
          if (!domains.includes(MAIL_TEST_DOMAIN)) throw new Error(`The instance does not hold ${MAIL_TEST_DOMAIN}. Run \`${MAIL_TEST_COMMAND}\` again: it keeps what is there.`);
          const outside = domains.filter((domain) => domain !== MAIL_TEST_DOMAIN);
          if (outside.length) throw new Error(`A test instance holds only ${MAIL_TEST_DOMAIN}, and this one also holds ${outside.join(", ")}.`);
          return MAIL_TEST_DOMAIN;
        });
        const messageId = `${randomUUID()}@${MAIL_TEST_DOMAIN}`;
        const sent = domainsOk && await step("send", async () => {
          const outcome = await instance.send(alice, { send: randomUUID(), messageId, from: alice, to: [bob], subject: "Open Workspace: the mail connection works", text: "Alice wrote this to Bob to test the organization's mail server." });
          if (outcome.state !== "submitted") throw new Error(`The instance refused it: ${outcome.recipients.map((recipient) => recipient.reply).filter(Boolean).join("; ")}`);
          return `${alice} → ${bob}`;
        });
        if (sent) {
          await step("receive", async () => {
            const until = Date.now() + ARRIVAL_MS;
            for (;;) {
              if ((await instance.list(bob, 20)).some((email) => email.messageId === messageId)) return `in ${bob}'s inbox`;
              if (Date.now() > until) throw new Error(`The message did not reach ${bob}'s inbox within ${ARRIVAL_MS / 1000} seconds.`);
              await wait(250);
            }
          });
        }
        if (domainsOk) {
          await step("outside", async () => {
            const outcome = await instance.send(alice, { send: randomUUID(), messageId: `${randomUUID()}@${MAIL_TEST_DOMAIN}`, from: alice, to: [OUTSIDE_ADDRESS], subject: "Open Workspace: this must not leave", text: "A test instance refuses mail outside its domain." });
            if (outcome.state !== "refused") throw new Error(`The instance accepted mail to ${OUTSIDE_ADDRESS}: a test instance must refuse every domain but ${MAIL_TEST_DOMAIN}.`);
            return outcome.recipients[0]?.reply ?? "refused";
          });
        }
      }
      const ok = checks.every((check) => check.ok);
      const address = await settings.address(context.workspace);
      await deps.events?.publish(context, "mail.connection.tested", { mode, ok, failed: checks.filter((check) => !check.ok).map((check) => check.step), ...(address ? { address } : {}) });
      return { ok, mode, checks };
    },
  };
}
export type Mail = ReturnType<typeof createMail>;
