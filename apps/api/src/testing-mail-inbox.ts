import assert from "node:assert/strict";

/** Read the inbox over JMAP with the recipient's own credentials, independently of the sending provider. */
export async function recipientInbox(url: string, address: string, password: string) {
  const headers = { authorization: `Basic ${Buffer.from(`${address}:${password}`).toString("base64")}`, "content-type": "application/json" };
  const session = await fetch(`${url}/.well-known/jmap`, { headers });
  assert.equal(session.status, 200);
  const mail = "urn:ietf:params:jmap:mail";
  const { primaryAccounts } = await session.json() as { primaryAccounts: Record<string, string> };
  const accountId = primaryAccounts[mail];
  assert.ok(accountId);
  async function get<T>(calls: unknown[], method: string) {
    const reply = await fetch(`${url}/jmap/`, { method: "POST", headers,
      body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", mail], methodCalls: calls }) });
    assert.equal(reply.status, 200);
    const { methodResponses } = await reply.json() as { methodResponses: [string, unknown, string][] };
    for (const [name] of methodResponses) assert.notEqual(name, "error");
    const result = methodResponses.find(([name]) => name === method);
    assert.ok(result);
    return result[1] as T;
  }
  const folders = await get<{ list: { id: string; role?: string }[] }>([["Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }, "boxes"]], "Mailbox/get");
  const folder = folders.list.find(box => box.role === "inbox");
  assert.ok(folder);
  return async () => {
    type Part = { partId: string | null; type: string; language?: string[] | null; "header:Content-Type"?: string; subParts?: Part[] };
    type Message = {
      subject: string; from: { email: string }[]; to: { email: string }[];
      bodyStructure: Part; bodyValues: Record<string, { value: string }>;
    };
    const messages = await get<{ list: Message[] }>([["Email/query", { accountId, filter: { inMailbox: folder.id } }, "found"],
      ["Email/get", { accountId, "#ids": { resultOf: "found", name: "Email/query", path: "/ids" },
        properties: ["subject", "from", "to", "bodyStructure", "bodyValues"],
        bodyProperties: ["partId", "type", "language", "header:Content-Type"], fetchAllBodyValues: true }, "messages"]], "Email/get");
    return messages.list;
  };
}
