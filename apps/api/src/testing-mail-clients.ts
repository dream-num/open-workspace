import type { TestContext } from "node:test";
import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import type { nativeMailServer } from "./testing-mail-native.ts";

type Server = NonNullable<Awaited<ReturnType<typeof nativeMailServer>>>;
type Credentials = { user: string; pass: string };

// Only the loopback daemon's ephemeral --test certificate is self-signed.
const host = "127.0.0.1";
const tls = { rejectUnauthorized: false };

export function mailClients(server: Pick<Server, "imapPort" | "imapStarttlsPort" | "subPort" | "smtpsPort">, sender: Credentials) {
  const imap = (t: TestContext, auth = sender, mode: "tls" | "starttls" | "plain" = "tls") => {
    const client = new ImapFlow({
      host, tls, auth, port: mode === "tls" ? server.imapPort : server.imapStarttlsPort,
      secure: mode === "tls", doSTARTTLS: mode === "starttls", logger: false, disableAutoIdle: true,
      socketTimeout: 10_000,
    });
    const errors: Error[] = [];
    client.on("error", (error) => errors.push(error));
    t.after(async () => {
      try {
        if (client.usable) await client.logout();
      } finally {
        client.close();
      }
      if (errors.length) throw errors[0];
    });
    return client;
  };

  const smtp = (t: TestContext, mode: "tls" | "starttls" | "plain" | "pool" = "starttls", auth: Credentials | null = sender) => {
    const secure = mode === "tls" || mode === "pool";
    const transport = createTransport({
      host, tls, auth: auth ?? undefined, secure, port: secure ? server.smtpsPort : server.subPort,
      requireTLS: mode === "starttls", ignoreTLS: mode === "plain", forceAuth: !!auth, authMethod: "PLAIN",
      pool: mode === "pool", maxConnections: 2, socketTimeout: 10_000,
    });
    t.after(() => transport.close());
    return transport;
  };
  return { imap, smtp };
}
