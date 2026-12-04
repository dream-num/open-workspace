import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Package A4 (Private models, AI-08) end-to-end across HTTP and MCP on both SQLite and PostgreSQL:
 * - Connects the optional local model service (`services/llm`, running its real HTTP server via tests/support/llm-stub.mjs)
 *   using the `self-hosted` preset (marked private by default, bearer key sealed and never shown again).
 * - Tests discovery of `qwen2.5-0.5b-instruct` (chat/tools/structured-output, 4096 context) and `nomic-embed-text-v1.5`
 *   (embedding, 2048 context), plus authenticated `/v1/catalog` commercial-use provenance.
 * - Verifies a `fast` use (`models.voiceTidy` via `models.voice.tidy`), private-only documents (`models.policy.privateData`),
 *   streaming chat, and 768-dim embeddings work offline over HTTP and MCP through `services/llm`.
 * - Verifies a keyless self-hosted server with an explicit initial `models` list (including `bge-m3`) works without `/v1/models`.
 */

const MODULES = "organization,authorization,admin,localization,region,models,modelsfixture";
const llmStubPath = fileURLToPath(new URL("../../../tests/support/llm-stub.mjs", import.meta.url));
let llm: { port: number; url: string; key: string; stop(): void };

before(async () => {
  const child = spawn(process.execPath, [llmStubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const info = JSON.parse(line) as { port: number; url: string; key: string };
  llm = { ...info, stop: () => child.kill() };
});
after(() => llm.stop());

/** A keyless self-hosted OpenAI-compatible server that publishes no /v1/models list. */
async function startKeylessServer() {
  const seen: { path: string; auth?: string; model?: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "/";
      if (req.method === "POST" && path === "/v1/chat/completions") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string; messages: { role: string; content: string }[] };
        seen.push({ path, auth: req.headers.authorization, model: body.model });
        const user = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-keyless",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: `Keyless ${body.model}: ${user}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 },
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: AI-08: self-hosted services/llm private connection serves fast uses, private documents, streaming and embeddings offline over HTTP and MCP`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, {
      WORKSPACE_MODULES: MODULES,
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_REGION_ID: "eu-central",
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    });
    if (pg) t.after(() => pg.stop());

    const hedy = await app.person("hedy", "owner");
    await app.database.accounts.addAdministrator("olga@example.com", Date.now());
    const olga = await app.person("olga", "admin");
    await app.database.accounts.claimAdministrator("olga@example.com", "olga");
    const grace = await app.person("grace", "member");

    const seenResponses: string[] = [];
    const http = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
      const answer = await app.capability(id, input, who);
      seenResponses.push(JSON.stringify(answer.body));
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const setting = async (key: string, value: unknown, who: Headers = hedy) => {
      const own = ((await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who)).find((entry) => entry.key === key))?.own;
      const changed = await app.capability("admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: own?.version ?? 0 }, who);
      assert.equal(changed.status, 200, `${key}: ${JSON.stringify(changed.body)}`);
    };
    const tool = async (who: { headers: Headers }, id: string, input: object, person?: Headers): Promise<{ refused: boolean; text: string; body: unknown }> => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who.headers);
      assert.ok(body.result, JSON.stringify(body));
      seenResponses.push(JSON.stringify(body));
      if (person && body.result.isError && await app.confirm(body.result.structuredContent, person)) return tool(who, id, input);
      return {
        refused: Boolean(body.result.isError),
        text: body.result.content[0].text as string,
        body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text),
      };
    };

    // 1. Verify the commercial-use catalog endpoint on services/llm requires bearer auth and lists Apache-2.0 provenance.
    assert.equal((await fetch(`${llm.url}/catalog`)).status, 401);
    const catalogBody = await (await fetch(`${llm.url}/catalog`, { headers: { authorization: `Bearer ${llm.key}` } })).json() as {
      data: { id: string; license: string; version: string; source: string; installed: boolean; context_length: number }[];
    };
    assert.deepEqual(catalogBody.data.map((entry) => [entry.id, entry.license, entry.installed, entry.context_length]), [
      ["qwen2.5-0.5b-instruct", "Apache-2.0", true, 4096],
      ["nomic-embed-text-v1.5", "Apache-2.0", true, 2048],
    ]);

    // 2. Preset list offers `self-hosted` marked private with optional key.
    const presets = await http<{ id: string; private?: boolean; key: string }[]>("models.preset.list", {}, olga);
    const selfHosted = presets.find((entry) => entry.id === "self-hosted");
    assert.ok(selfHosted);
    assert.deepEqual([selfHosted.private, selfHosted.key], [true, "optional"]);

    // 3. Deployment administrator connects services/llm using `self-hosted`: defaults to private, key sealed.
    const connection = await http<{ id: string; private: boolean; keySet: boolean; models: number; version: number }>(
      "models.connection.create",
      { preset: "self-hosted", name: "Local LLM", address: llm.url, key: llm.key },
      olga,
    );
    assert.deepEqual([connection.private, connection.keySet, connection.models], [true, true, 0]);

    // 4. Test connection fetches both catalog models with context lengths and inferred capabilities.
    const tested = await http<{ ok: boolean; models: number; connection: { health?: { ok: boolean } } }>(
      "models.connection.test",
      { id: connection.id },
      olga,
    );
    assert.deepEqual([tested.ok, tested.models, tested.connection.health?.ok], [true, 2, true]);

    const models = await http<{ model: string; capabilities: string[]; contextLength?: number; private: boolean }[]>(
      "models.model.list",
      { connection: connection.id },
      olga,
    );
    assert.deepEqual(
      models.map((entry) => [entry.model, entry.capabilities, entry.contextLength, entry.private]),
      [
        ["nomic-embed-text-v1.5", ["embedding"], 2048, true],
        ["qwen2.5-0.5b-instruct", ["chat", "tools", "structured-output"], 4096, true],
      ],
    );

    // 5. Set defaults for fast, chat and embedding, and turn on features using the private connection.
    const qwen = { connection: connection.id, model: "qwen2.5-0.5b-instruct" };
    const nomic = { connection: connection.id, model: "nomic-embed-text-v1.5" };
    await http("models.default.set", { kind: "fast", model: qwen }, olga);
    await http("models.default.set", { kind: "chat", model: qwen }, olga);
    await http("models.default.set", { kind: "embedding", model: nomic }, olga);

    const { features } = await http<{ features: { id: string; version: number }[] }>("models.feature.list", {}, hedy);
    for (const id of ["models.tidying", "modelsfixture.summaries", "modelsfixture.documents", "modelsfixture.indexing"]) {
      const feature = features.find((entry) => entry.id === id);
      assert.ok(feature, `missing feature ${id}`);
      await http("models.feature.enable", { feature: id, expectedVersion: feature.version }, hedy);
    }
    await setting("models.voice.tidy", ["modelsfixture.voice"]);
    await setting("models.policy.privateData", ["documents"]);

    // 6. Fast use (`models.voiceTidy` via `models.voice.tidy`) works offline through services/llm over HTTP and MCP.
    const tidiedHttp = await http<{ text: string; spoken: string; changed: boolean }>(
      "models.voice.tidy",
      { use: "modelsfixture.voice", text: "um send the report on Friday uh please" },
      grace,
    );
    assert.deepEqual(tidiedHttp, {
      text: "Send the report on Friday please.",
      spoken: "um send the report on Friday uh please",
      changed: true,
    });

    const graceApp = await app.app("Grace's assistant", grace);
    const tidiedMcp = await tool(graceApp, "models.voice.tidy", { use: "modelsfixture.voice", text: "uh ship the build tomorrow" }, grace);
    assert.equal(tidiedMcp.refused, false, tidiedMcp.text);
    assert.deepEqual(tidiedMcp.body, {
      text: "Ship the build tomorrow.",
      spoken: "uh ship the build tomorrow",
      changed: true,
    });

    // 7. Private-only documents (`models.policy.privateData: ["documents"]`) work through the self-hosted private connection over HTTP and MCP.
    const docHttp = await http<{ summary: string }>("modelsfixture.document.summarize", { text: "Confidential board agenda." }, grace);
    assert.match(docHttp.summary, /Private answer from qwen2\.5-0\.5b-instruct: Confidential board agenda\./);
    const docMcp = await tool(graceApp, "modelsfixture.document.summarize", { text: "Quarterly financial draft." }, grace);
    assert.equal(docMcp.refused, false, docMcp.text);
    assert.match((docMcp.body as { summary: string }).summary, /Private answer from qwen2\.5-0\.5b-instruct: Quarterly financial draft\./);

    // 8. Streaming chat and 768-dim embeddings work through services/llm over HTTP and MCP.
    const streamed = await http<{ summary: string; pieces?: number }>("modelsfixture.text.summarize", { text: "Stream check", stream: true }, grace);
    assert.match(streamed.summary, /Private answer from qwen2\.5-0\.5b-instruct: Stream check/);
    assert.ok((streamed.pieces ?? 0) >= 2);

    const embeddedHttp = await http<{ vectors: number[][] }>("modelsfixture.text.embed", { texts: ["private search query", "internal memo"] }, grace);
    assert.deepEqual(embeddedHttp.vectors.map((vector) => vector.length), [768, 768]);
    const embeddedMcp = await tool(graceApp, "modelsfixture.text.embed", { texts: ["offline vector"] }, grace);
    assert.equal(embeddedMcp.refused, false, embeddedMcp.text);
    assert.equal((embeddedMcp.body as { vectors: number[][] }).vectors[0].length, 768);

    // 9. Usage records every private call and never leaks the bearer secret.
    const usage = await http<{ use: string; model: string; outcome: string; connectionName?: string }[]>(
      "models.usage.list",
      { limit: 20 },
      hedy,
    );
    assert.ok(usage.some((entry) => entry.use === "models.voiceTidy" && entry.model === "qwen2.5-0.5b-instruct" && entry.outcome === "done"));
    assert.ok(usage.some((entry) => entry.use === "modelsfixture.document" && entry.model === "qwen2.5-0.5b-instruct" && entry.outcome === "done"));
    assert.ok(usage.some((entry) => entry.use === "modelsfixture.index" && entry.model === "nomic-embed-text-v1.5" && entry.outcome === "done"));

    // 10. Keyless self-hosted server with explicit initial model list (including BGE embedding) works without /v1/models.
    const keyless = await startKeylessServer();
    t.after(() => keyless.close());
    const ownServer = await http<{ id: string; private: boolean; keySet: boolean; models: number }>(
      "models.connection.create",
      { preset: "self-hosted", name: "Internal vLLM", address: keyless.url, models: ["qwen2.5:7b", "bge-m3"] },
      olga,
    );
    assert.deepEqual([ownServer.private, ownServer.keySet, ownServer.models], [true, false, 2]);
    const ownModels = await http<{ model: string; capabilities: string[]; private: boolean }[]>(
      "models.model.list",
      { connection: ownServer.id },
      olga,
    );
    assert.deepEqual(ownModels.map((entry) => [entry.model, entry.capabilities, entry.private]), [
      ["bge-m3", ["embedding"], true],
      ["qwen2.5:7b", ["chat", "tools", "structured-output"], true],
    ]);

    const summaryUse = (await http<{ uses: { id: string; version: number }[] }>("models.use.list", {}, hedy)).uses.find((u) => u.id === "modelsfixture.summary")!;
    await http("models.use.update", { use: "modelsfixture.summary", expectedVersion: summaryUse.version, model: { connection: ownServer.id, model: "qwen2.5:7b" } }, hedy);
    const keylessAnswer = await http<{ summary: string }>("modelsfixture.text.summarize", { text: "No auth needed" }, grace);
    assert.equal(keylessAnswer.summary, "Keyless qwen2.5:7b: No auth needed");
    assert.equal(keyless.seen[0].auth, undefined);

    // 10b. Malformed initial model ids and fixed-address presets with initial models are refused with 400 invalid_input.
    for (const bad of ["bad model", "bad\nmodel", "org/../secret", "model?x=1", "a\\b"]) {
      const rejected = await app.capability(
        "models.connection.create",
        { preset: "self-hosted", address: keyless.url, models: [bad] },
        olga,
      );
      assert.deepEqual([rejected.status, rejected.body.code], [400, "invalid_input"], `expected invalid_input for ${JSON.stringify(bad)}`);
    }
    for (const fixedPreset of ["google", "deepl"] as const) {
      const rejected = await app.capability(
        "models.connection.create",
        { preset: fixedPreset, key: "fake-key-for-validation", models: ["custom-model"] },
        olga,
      );
      assert.deepEqual([rejected.status, rejected.body.code], [400, "invalid_input"], `expected invalid_input for fixed preset ${fixedPreset}`);
    }

    // 11. Setup connect with `self-hosted` marks the connection private and greets through services/llm.
    const connected = await http<{ connection: { id: string; models: number }; greeting: string; proposal: { main?: { model: string } } }>(
      "models.setup.connect",
      { preset: "self-hosted", name: "Setup Local LLM", address: llm.url, key: llm.key },
      olga,
    );
    assert.equal(connected.connection.models, 2);
    assert.equal(connected.proposal.main?.model, "qwen2.5-0.5b-instruct");
    assert.ok(connected.greeting.length > 0);
    const setupConn = (await http<{ id: string; private: boolean }[]>("models.connection.list", {}, olga)).find((entry) => entry.id === connected.connection.id);
    assert.equal(setupConn?.private, true);

    // Bearer key never appears in any API or MCP response.
    for (const payload of seenResponses) {
      assert.ok(!payload.includes(llm.key), "private model key leaked in response");
    }
  });
}
