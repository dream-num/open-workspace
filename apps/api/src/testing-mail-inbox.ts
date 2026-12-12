import assert from "node:assert/strict";

/** Read the inbox via the native mail internal API, independently of the sending provider. */
export async function recipientInbox(url: string, address: string, secret: string, workspaceId = "default") {
  const headers = { authorization: `Bearer ${secret}`, "x-workspace-id": workspaceId };
  const mbxRes = await fetch(`${url}/internal/v1/mailboxes?workspaceId=${encodeURIComponent(workspaceId)}&address=${encodeURIComponent(address)}`, { headers });
  assert.equal(mbxRes.status, 200);
  const { mailboxes } = (await mbxRes.json()) as { mailboxes: { id: string; address: string }[] };
  const mailboxId = mailboxes[0]?.id;
  assert.ok(mailboxId, `Mailbox ${address} not found on native mail server`);

  return async () => {
    type Part = { partId: string | null; type: string; language?: string[] | null; "header:Content-Type"?: string; subParts?: Part[] };
    type Message = {
      subject: string; from: { email: string }[]; to: { email: string }[];
      bodyStructure: Part; bodyValues: Record<string, { value: string }>;
    };
    const searchRes = await fetch(`${url}/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/search?folder=inbox&limit=50`, { headers });
    assert.equal(searchRes.status, 200);
    const { messages } = (await searchRes.json()) as { messages: { id: string }[] };
    const result: Message[] = [];
    for (const summary of messages) {
      const detailRes = await fetch(`${url}/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(summary.id)}`, { headers });
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as {
        subject: string;
        from: { email: string }[];
        to: { email: string }[];
        bodyText: string;
        languages?: string[];
        attachments: { blobId: string; type: string; name: string }[];
      };
      const rawRes = await fetch(`${url}/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(summary.id)}/raw`, { headers });
      const raw = rawRes.ok ? await rawRes.text() : "";
      const bodyValues: Record<string, { value: string }> = { text: { value: detail.bodyText } };
      const subParts: Part[] = [{ partId: "text", type: "text/plain", ...(detail.languages ? { language: detail.languages } : {}) }];
      const calAtt = detail.attachments.find((a) => a.type.startsWith("text/calendar"));
      if (calAtt) {
        const blobRes = await fetch(`${url}/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/blobs/${encodeURIComponent(calAtt.blobId)}`, { headers });
        const calBytes = blobRes.ok ? await blobRes.text() : "";
        bodyValues.cal = { value: calBytes };
        const calCtMatch = /^Content-Type:\s*(text\/calendar[^\r\n]*)/im.exec(raw);
        subParts.push({
          partId: "cal",
          type: "text/calendar",
          "header:Content-Type": calCtMatch?.[1]?.trim() ?? calAtt.type,
        });
      }
      result.push({
        subject: detail.subject,
        from: detail.from,
        to: detail.to,
        bodyStructure: { partId: null, type: "multipart/mixed", subParts },
        bodyValues,
      });
    }
    return result;
  };
}
