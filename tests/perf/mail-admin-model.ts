import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export interface ModelCall {
  model: string;
  status?: number;
  tokens?: number;
  reads: { name: string; arguments: string }[];
}

// Observe the real provider's usage without storing its credential in a test workspace.
// Only the selected model's chat endpoint is forwarded.
export async function modelMeter(t: TestContext, model: string, calls: ModelCall[]) {
  const url = new URL(process.env.EVAL_MODEL_URL!);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw Error("Expected an HTTPS model endpoint.");
  const key = readFileSync(process.env.EVAL_MODEL_KEY_FILE!, "utf8").trim();
  if (!key || /\s/.test(key)) throw Error("Expected a file containing one key.");
  const token = randomUUID();
  const server = createServer(async (req, res) => {
    let call: ModelCall | undefined;
    try {
      const chat = req.url === "/v1/chat/completions" && req.method === "POST";
      if (req.headers.authorization !== "Bearer " + token || !chat) return res.writeHead(403).end();
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts).toString("utf8");
      if (body.includes(token) || body.includes("e2e-native-secret-")) return res.writeHead(400).end();
      const data = JSON.parse(body);
      if (data.model !== model) return res.writeHead(400).end();
      const previous = data.messages.findLast((m: { role: string }) => m.role === "assistant");
      const reads = (previous?.tool_calls ?? []).map((item: { function: ModelCall["reads"][number] }) => item.function)
        .filter((f: ModelCall["reads"][number]) => f.name === "mail_external_get");
      call = { model, reads };
      calls.push(call);
      const upstream = await fetch(url.href.replace(/\/$/, "") + "/chat/completions", {
        method: req.method, headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: body || undefined, redirect: "error", signal: AbortSignal.timeout(120_000),
      });
      call.status = upstream.status;
      if (!upstream.ok) return res.writeHead(upstream.status).end();
      res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
      let text = "";
      for await (const chunk of upstream.body!) {
        res.write(chunk);
        text += Buffer.from(chunk).toString("utf8");
      }
      for (const line of text.split("\n")) {
        if (!line.includes('"usage"')) continue;
        try {
          const usage = JSON.parse(line.replace(/^data: */, "")).usage;
          if (usage?.total_tokens) call.tokens = usage.total_tokens;
        } catch { /* Interleaved streaming events can contain ordinary text. */ }
      }
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { address: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1", key: token };
}
