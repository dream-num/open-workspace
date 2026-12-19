import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpProviderFor, mcpProviders } from "@open-workspace/automation-contracts/connectors";
import { WorkspaceError } from "@open-workspace/core/errors";
import { RetryLater } from "@open-workspace/server-core/tasks";
import { memoryCluster, sharedCooldowns } from "@open-workspace/server-core/cluster/repository";
import { createSearchGuard } from "./search-guard.ts";
import { createMcpClient } from "./mcp-client.ts";
import { outsideRecords } from "./outside-records.ts";

test("a resources-only MCP server lists its pages and reads authorized text through the registered endpoint", async () => {
  const methods: string[] = [];
  const endpoint = "https://sources.example/mcp";
  const uri = "crm://deals/41";
  const client = createMcpClient({
    rules: async () => ({ privateNetworks: false, loopback: false }),
    transport: async request => {
      assert.equal(request.url, endpoint);
      assert.equal(request.headers.authorization, "Bearer fixture");
      const rpc = JSON.parse(request.body!) as { id?: number; method: string; params?: { protocolVersion?: string; uri?: string; cursor?: string } };
      methods.push(rpc.method);
      let result: object;
      if (rpc.method === "initialize") result = { protocolVersion: rpc.params!.protocolVersion, serverInfo: { name: "Library", version: "1" }, capabilities: { resources: {} } };
      else if (rpc.method === "notifications/initialized") return { status: 202, text: "", headers: {}, truncated: false };
      else if (rpc.method === "resources/list") {
        assert.equal(rpc.params?.cursor, "page-2");
        result = { resources: [{ uri, name: "Renewal" }], nextCursor: "page-3" };
      } else if (rpc.method === "resources/read") {
        result = { contents: rpc.params?.uri === uri ? [{ uri, text: "Renewal in January" }] : [{ uri: "crm://logo", blob: "YQ==" }] };
      } else assert.fail("Unexpected MCP method " + rpc.method);
      return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), headers: { "content-type": "application/json" }, truncated: false };
    },
  });
  const presented = { header: "authorization", value: "Bearer fixture" };
  const tools = await client.tools(endpoint, presented);
  assert.deepEqual(tools.map(tool => [tool.name, tool.reads]), [["mcp:resources/list", true], ["mcp:resources/read", true]]);
  const page = await client.call(endpoint, presented, tools[0].name, { cursor: "page-2" });
  assert.deepEqual(page.records, [{ label: "Renewal", recordId: uri }]);
  assert.equal((page.data as { nextCursor: string }).nextCursor, "page-3");
  const read = await client.call(endpoint, presented, tools[1].name, { uri });
  assert.equal((read.data as { contents: { text: string }[] }).contents[0].text, "Renewal in January");
  await assert.rejects(client.call(endpoint, presented, tools[1].name, { uri: "crm://logo" }), /no text/);
  assert.equal(methods.includes("tools/list"), false);
});

test("a grant withdrawn during the post-handshake address check sends no tool arguments, cursor or resource URI", async () => {
  const sent: string[] = [];
  let initialized = false, granted = true;
  const client = createMcpClient({
    rules: async () => {
      if (initialized) granted = false;
      return { privateNetworks: false, loopback: false };
    },
    transport: async request => {
      const rpc = JSON.parse(request.body!) as { id?: number; method: string; params?: { protocolVersion: string } };
      sent.push(rpc.method);
      if (rpc.method === "notifications/initialized") {
        initialized = true;
        return { status: 202, text: "", headers: {}, truncated: false };
      }
      assert.equal(rpc.method, "initialize");
      const result = { protocolVersion: rpc.params!.protocolVersion, serverInfo: { name: "Library", version: "1" }, capabilities: { tools: {}, resources: {} } };
      return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), headers: { "content-type": "application/json" }, truncated: false };
    },
  });
  const authorize = async () => { if (!granted) throw new WorkspaceError("forbidden", "Access was withdrawn."); };
  for (const [name, args] of [["lookup", { id: "41" }], ["mcp:resources/list", { cursor: "next" }], ["mcp:resources/read", { uri: "crm://deals/41" }]] as const) {
    initialized = false;
    granted = true;
    sent.length = 0;
    await assert.rejects(client.call("https://sources.example/mcp", undefined, name, args, authorize),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden");
    assert.deepEqual(sent, ["initialize", "notifications/initialized"]);
  }
});

test("record citations use stable external ids and public navigation links", () => {
  const records = outsideRecords({ results: [
    { id: "41", properties: { dealname: "Renewal" }, url: "https://crm.example/deals/41" },
    { Id: "S-7", Name: "Renewal", recordUrl: "https://crm.example/deals/7?access_token=fixture" },
    { title: "No record identity" },
    { id: "/temporary/report?sig=fixture", name: "Temporary report" },
    { webUrl: "https://crm.example/app#/report?access_token=fixture", name: "Short-lived access" },
  ] }, [{ type: "resource_link", uri: "https://crm.example/files/report?X-Amz-Signature=fixture", name: "Temporary download" }]);
  assert.deepEqual(records, [
    { label: "Renewal", recordId: "41", href: "https://crm.example/deals/41" },
    { label: "Renewal", recordId: "S-7" },
  ]);
});

test("each built-in MCP service is recognized after its address is serialized for storage", () => {
  for (const provider of mcpProviders) {
    const address = URL.parse(provider.address)!.href;
    assert.equal(mcpProviderFor({ kind: "mcp", address })?.id, provider.id);
  }
});

test("a built-in MCP service registers a public client with only the workspace callback", async () => {
  const origin = "https://mcp.notion.com";
  const address = origin + "/mcp";
  const callback = "https://workspace.example/workspace-api/automation/connectors/signed-in";
  let registration = origin + "/register";
  let methods = ["none"];
  const posted: { url: string; body: unknown }[] = [];
  const client = createMcpClient({
    rules: async () => ({ privateNetworks: false, loopback: false }),
    transport: async request => {
      const json = (body: object) => ({ status: 200, text: JSON.stringify(body), headers: { "content-type": "application/json" }, truncated: false });
      if (request.method === "POST") {
        posted.push({ url: request.url, body: JSON.parse(request.body!) });
        return json({ client_id: "registered", redirect_uris: [callback], token_endpoint_auth_method: "none" });
      }
      if (request.url.includes("oauth-protected-resource")) return json({ resource: address, authorization_servers: [origin] });
      return json({
        issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token",
        response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: methods, registration_endpoint: registration,
      });
    },
  });
  assert.equal(await client.registerPublicClient(address, callback), "registered");
  assert.deepEqual(posted, [{ url: registration, body: {
    client_name: "Open Workspace", redirect_uris: [callback], grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"], token_endpoint_auth_method: "none",
  } }]);
  await assert.rejects(client.registerPublicClient(address + "?other", callback), /requires an OAuth client ID/);
  await assert.rejects(client.registerPublicClient("https://api.githubcopilot.com/mcp/", callback), /requires an OAuth client ID/);
  methods = ["client_secret_post"];
  await assert.rejects(client.registerPublicClient(address, callback), /Automatic registration failed/);
  methods = ["none"];
  registration = "https://other.example/register";
  await assert.rejects(client.registerPublicClient(address, callback), /Automatic registration failed/);
  assert.equal(posted.length, 1);
});

test("a second search client blocks the same grant across workers until the database clock expires", async () => {
  let at = 1000;
  const store = memoryCluster(() => at);
  let sent = 0;
  function worker() {
    const searchGuard = createSearchGuard(() => at, sharedCooldowns(store));
    const client = createMcpClient({
      now: () => at, searchGuard,
      rules: async () => ({ privateNetworks: false, loopback: false }),
      transport: async () => {
        sent++;
        return { status: 429, headers: { "retry-after": "60" }, text: "", truncated: false };
      },
    });
    return { open: (key: string) => client.open("https://index.example/mcp", undefined, undefined, key), measures: searchGuard.measures };
  }
  const first = worker();
  const second = worker();
  await assert.rejects(first.open("one"), RetryLater);
  at += 1000;
  await assert.rejects(second.open("one"), (error: unknown) => error instanceof RetryLater && error.afterMs === 59_000);
  assert.equal(sent, 1);
  assert.equal(first.measures().search_rate_limited_total, 1);
  assert.equal(second.measures().search_cooldown_blocked_total, 1);
  assert.equal(second.measures().search_requests_total, 0);
  await assert.rejects(second.open("two"), RetryLater);
  at += 59_000;
  await assert.rejects(second.open("one"), RetryLater);
  assert.equal(sent, 3);
});

test("catalog discovery respects provider cooldowns and timeouts without a second attempt", async () => {
  const searchGuard = createSearchGuard(() => 0);
  let status = 429;
  const client = createMcpClient({
    searchGuard,
    rules: async () => ({ privateNetworks: false, loopback: false }),
    transport: async () => ({ status, headers: { "retry-after": "60" }, text: "", truncated: false }),
  });
  const discover = (catalogGrant: string) => client.tools("https://search.example/mcp", undefined, { catalogGrant });
  await assert.rejects(discover("one"), RetryLater);
  await assert.rejects(discover("one"), RetryLater);
  status = 504;
  await assert.rejects(discover("two"));
  const counters = searchGuard.measures();
  assert.equal(counters.search_catalog_retries_total, 0);
  assert.equal(counters.search_catalog_failures_total, 3);
  assert.equal(counters.search_requests_total, 2);
  assert.equal(counters.search_timeouts_total, 1);
  assert.equal(counters.search_cooldown_blocked_total, 1);
});

test("search cooldown is per grant and stops requests before another handshake", async () => {
  let now = 0;
  let status = 429;
  let header: string | undefined = "60";
  const methods: string[] = [];
  const client = createMcpClient({
    now: () => now,
    rules: async () => ({ privateNetworks: false, loopback: false }),
    transport: async request => {
      const { id, method, params } = JSON.parse(request.body!);
      methods.push(method);
      if (method === "initialize") {
        const result = { protocolVersion: params.protocolVersion, serverInfo: { name: "Index", version: "1" }, capabilities: { tools: {} } };
        return { status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ jsonrpc: "2.0", id, result }), truncated: false };
      }
      if (method === "notifications/initialized") return { status: 202, headers: {}, text: "", truncated: false };
      assert.equal(method, "tools/call");
      if (status === 200) {
        const result = header === "structured"
          ? { isError: true, content: [], structuredContent: { error: { code: "RATE_LIMIT_EXCEEDED" } } }
          : { isError: !!header, content: [{ type: "text", text: "Rate limit exceeded. Wait 24 hours." }] };
        return { status, headers: { "content-type": "application/json" }, text: JSON.stringify({ jsonrpc: "2.0", id, result }), truncated: false };
      }
      return { status, headers: { "retry-after": header }, text: "not evidence", truncated: false };
    },
  });
  const open = (grant: string) => client.open("https://search.example/mcp", undefined, undefined, grant);
  const limited = (ms: number) => (error: unknown) => error instanceof RetryLater && error.afterMs === ms && !error.unavailable;
  const lookup = async (grant: string) => {
    const session = await open(grant);
    try { await session.call("search", {}); } finally { await session.close(); }
  };
  await assert.rejects(lookup("one"), limited(60_000));
  now = 1_000;
  await assert.rejects(open("one"), limited(59_000));
  assert.equal(methods.length, 3);
  header = undefined;
  await assert.rejects(lookup("two"), limited(30_000));
  assert.equal(methods.length, 6);
  now = 60_000;
  status = 503;
  header = new Date(70_000).toUTCString();
  await assert.rejects(lookup("one"), limited(10_000));
  assert.equal(methods.length, 9);
  status = 200;
  await assert.rejects(lookup("three"), limited(30_000));
  await assert.rejects(open("three"), limited(30_000));
  header = undefined;
  await lookup("four");
  await lookup("four");
  assert.equal(methods.length, 18);
  header = "structured";
  await assert.rejects(lookup("five"), limited(30_000));
  await assert.rejects(open("five"), limited(30_000));
  assert.equal(methods.length, 21);
});

test("a search cannot wait beyond its budget for a JSON-RPC reply after HTTP acceptance", { timeout: 3000 }, async () => {
  const searchGuard = createSearchGuard(Date.now);
  const client = createMcpClient({
    timeoutMs: 200, searchGuard,
    rules: async () => ({ privateNetworks: false, loopback: false }),
    transport: async request => {
      const { method, params, id } = JSON.parse(request.body!);
      if (method !== "initialize") return { status: 202, headers: {}, text: "", truncated: false };
      const result = { protocolVersion: params.protocolVersion, serverInfo: { name: "Index", version: "1" }, capabilities: { tools: {} } };
      return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result }), headers: { "content-type": "application/json" }, truncated: false };
    },
  });
  const session = await client.open("https://search.example/mcp", undefined, undefined, "grant");
  try { await assert.rejects(session.tools(), { code: "unavailable" }); } finally { await session.close(); }
  assert.equal(searchGuard.measures().search_timeouts_total, 1);
});

test("search initialization and discovery spend the same timeout and never publish a partial response", async () => {
  for (const truncated of [false, true]) {
    let now = 0;
    const budgets: number[] = [];
    const client = createMcpClient({
      now: () => now, timeoutMs: 1000,
      rules: async () => ({ privateNetworks: false, loopback: false }),
      transport: async request => {
        const { method, params, id } = JSON.parse(request.body!);
        budgets.push(request.timeoutMs);
        if (method === "notifications/initialized") {
          now += 300;
          return { status: 202, headers: {}, text: "", truncated: false };
        }
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, serverInfo: { name: "Index", version: "1" }, capabilities: { tools: {} } }
          : { tools: [] };
        now += method === "initialize" ? 400 : truncated ? 10 : 301;
        return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result }), headers: { "content-type": "application/json" }, truncated: method === "tools/list" && truncated };
      },
    });
    const session = await client.open("https://search.example/mcp", undefined, undefined, "grant");
    try { await assert.rejects(session.tools(), RetryLater); } finally { await session.close(); }
    assert.deepEqual(budgets, [1000, 600, 300]);
  }
});

test("a fresh catalog and its invocation share one handshake and recheck the grant before sending arguments", async () => {
  const methods: string[] = [];
  let withdraw = false;
  let permitted = true;
  const client = createMcpClient({
    searchGuard: createSearchGuard(Date.now, {
      remaining: async () => {
        if (withdraw) permitted = false;
        return 0;
      },
      extend: async () => assert.fail(),
    }),
    rules: async () => ({ privateNetworks: false, loopback: false }),
    transport: async request => {
      const { method, params, id } = JSON.parse(request.body!);
      methods.push(method);
      assert.equal(request.headers.traceparent, "test-parent");
      let result: object;
      if (method === "initialize") result = { protocolVersion: params.protocolVersion, serverInfo: { name: "Search", version: "1" }, capabilities: { tools: {} } };
      else if (method === "notifications/initialized") return { status: 202, text: "", headers: {}, truncated: false };
      else if (method === "tools/list") result = { tools: [{ name: "lookup", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
      else if (method === "tools/call") {
        assert.equal(params._meta.traceparent, "test-parent");
        assert.equal(params.arguments.query, "sample");
        result = { content: [{ type: "text", text: "answer" }] };
      } else assert.fail(method);
      return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id, result }), headers: { "content-type": "application/json" }, truncated: false };
    },
  });
  const session = await client.open("https://tools.example/mcp", undefined, { traceparent: "test-parent" }, "grant");
  try {
    const [tool] = await session.tools();
    assert.equal(tool.reads, true);
    const result = await session.call(tool.name, { query: "sample" }, async () => { methods.push("grant"); }, { traceparent: "test-parent" });
    assert.equal(result.data, "answer");
    assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "grant", "tools/call"]);
    // The grant is withdrawn during the next shared store check.
    withdraw = true;
    await assert.rejects(session.call(tool.name, { query: "private" }, async () => {
      if (!permitted) throw new WorkspaceError("forbidden", "Access was withdrawn.");
    }), (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden");
    assert.equal(methods.filter(method => method === "tools/call").length, 1);
  } finally {
    await session.close();
  }
});
