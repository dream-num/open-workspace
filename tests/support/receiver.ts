import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * A receiver of the workspace's deliveries (X1), as an outside program would run one: it listens on this machine,
 * which the servers the tests start may reach over plain HTTP (WORKSPACE_TESTING), keeps every request it is sent,
 * answers what the test says, and can hold requests until the test lets them go. Its check of a signature is
 * written here from the Standard Webhooks specification, apart from the server's code, so that the two must agree.
 */

export interface CloudEvent {
  specversion: string; id: string; type: string; source: string; subject?: string; time: string; data: Record<string, unknown>;
}
export interface Delivery { path: string; headers: IncomingHttpHeaders; body: string; event: CloudEvent; at: number }
type Answer = { status: number; headers?: Record<string, string> };

export async function startReceiver() {
  const deliveries: Delivery[] = [];
  let answer: (path: string) => Answer = () => ({ status: 204 });
  let holding: (path: string) => boolean = () => false;
  const held: (() => void)[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const reply = () => {
        deliveries.push({ path: request.url ?? "/", headers: request.headers, body, event: JSON.parse(body) as CloudEvent, at: Date.now() });
        const { status, headers } = answer(request.url ?? "/");
        response.writeHead(status, headers).end();
      };
      if (holding(request.url ?? "/")) held.push(reply);
      else reply();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    deliveries,
    url: (path: string) => `${base}${path}`,
    /** What it is sent at a path. */
    at: (path: string) => deliveries.filter((delivery) => delivery.path === path),
    answer: (next: (path: string) => Answer) => { answer = next; },
    hold: (which: (path: string) => boolean) => { holding = which; },
    release: () => { holding = () => false; for (const reply of held.splice(0)) reply(); },
    async stop() {
      for (const reply of held.splice(0)) reply();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Whether a delivery is signed with a secret: one of the signatures over `id.timestamp.body`, sent within five minutes. */
export function verifies(secret: string, delivery: Pick<Delivery, "headers" | "body">, body = delivery.body) {
  const id = String(delivery.headers["webhook-id"]);
  const timestamp = String(delivery.headers["webhook-timestamp"]);
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = Buffer.from(createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64"));
  return String(delivery.headers["webhook-signature"]).split(" ").some((signature) => {
    const [version, value] = signature.split(",");
    const given = Buffer.from(value ?? "");
    return version === "v1" && given.length === expected.length && timingSafeEqual(given, expected);
  });
}
