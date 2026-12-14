import { LIVE_ROUTE } from "@open-workspace/core/live";
import type { Routes } from "./service.ts";

/*
 * Configurations of a company's own load balancer, printed from the roster (N5; docs/design/cluster.md, section 9):
 * `ows lb nginx` or `lb haproxy`. They route as the gateway does (gateway.ts): the page, the API and MCP use `api`. The live
 * channel prefers dedicated processes with API backups. Route collaboration, everything under /universer-api/, by consistent hashing
 * on the unit id among `collab` processes; WebSocket upgrades passed on. A request a process could not take is sent to
 * the next. They are printed again when machines change, or kept current with `--watch`.
 */

export const balancers = ["nginx", "haproxy"] as const;
export type Balancer = (typeof balancers)[number];

export interface BalancerOptions {
  /** Where the load balancer listens: a port, or host:port. 80 by default; TLS is the operator's to add. */
  listen?: string;
  /** When the roster was read, written in the header. */
  at?: Date;
}

const header = (kind: string, routes: Routes, at: Date) => [
  `Open Workspace: ${kind} configuration printed by \`ows lb ${kind}\` from the cluster's roster at ${at.toISOString()}.`,
  `${routes.api.length} api, ${routes.collab.length} collab and ${routes.live?.length ?? 0} live processes. Print it again when machines join or leave, or run the command with --watch.`,
];

/** A name the configuration may use for a process: its machine's name, made safe, with the port when a machine has several. */
function names(endpoints: Routes["api"]) {
  const safe = (text: string) => text.replace(/[^A-Za-z0-9_.-]/g, "-");
  return endpoints.map((endpoint) => {
    const twice = endpoints.filter((other) => other.name === endpoint.name).length > 1;
    return { ...endpoint, label: safe(twice ? `${endpoint.name}-${endpoint.address.slice(endpoint.address.lastIndexOf(":") + 1)}` : endpoint.name) };
  });
}

/**
 * nginx: two upstreams, the second hashed consistently on the unit, `proxy_next_upstream` for requests a process could
 * not take, and the WebSocket headers. nginx without its commercial health checks learns of a process that drains only
 * when the configuration is printed again; its failed connections are retried on the next process meanwhile.
 */
export function nginxConfig(routes: Routes, options: BalancerOptions = {}): string {
  const at = options.at ?? new Date();
  // Collaboration falls back to the api processes, which run it too where the two roles share a process.
  const collab = routes.collab.length ? routes.collab : routes.api;
  const server = (endpoint: { address: string; label: string }) => `    server ${endpoint.address} max_fails=1 fail_timeout=5s;  # ${endpoint.label}`;
  const upstream = (endpoints: Routes["api"]) => endpoints.length ? names(endpoints).map(server) : ["    server 127.0.0.1:9 down;  # no process serves this now"];
  const proxied = (upstreamName: string) => [
    `        proxy_pass http://${upstreamName};`,
    "        proxy_http_version 1.1;",
    "        proxy_set_header Host $host;",
    "        proxy_set_header Upgrade $http_upgrade;",
    "        proxy_set_header Connection $workspace_connection;",
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    "        proxy_set_header X-Forwarded-Host $host;",
    "        proxy_set_header X-Request-Id $request_id;",
    "        proxy_read_timeout 1h;",
    "        proxy_buffering off;",
    "        proxy_next_upstream error timeout http_502 http_503;",
    "        proxy_next_upstream_tries 3;",
  ];
  return [
    ...header("nginx", routes, at).map((line) => `# ${line}`),
    "",
    "map $http_upgrade $workspace_connection {",
    "    default upgrade;",
    "    ''      close;",
    "}",
    "# The unit a request of collaboration is about, in its path or its query; else who asks, so that a session ticket",
    "# is presented where it was given.",
    "map $request_uri $workspace_unit {",
    "    default \"$remote_addr$http_authorization\";",
    "    \"~/(?:unit|object|history)/(?<unit>[A-Za-z0-9_-]+)\" $unit;",
    "    \"~[?&]unitID=(?<query_unit>[A-Za-z0-9_-]+)\" $query_unit;",
    "}",
    "",
    ...(routes.live?.length ? ["upstream workspace_live {", "    least_conn;", ...upstream(routes.live), ...names(routes.api).map(entry => `    server ${entry.address} backup;  # ${entry.label}`), "}"] : []),
    "upstream workspace_api {",
    ...upstream(routes.api),
    "    keepalive 32;",
    "}",
    "upstream workspace_collab {",
    "    hash $workspace_unit consistent;",
    ...upstream(collab),
    "}",
    "",
    "server {",
    `    listen ${options.listen ?? "80"};`,
    "    client_max_body_size 0;",
    ...(routes.live?.length ? [`    location = ${LIVE_ROUTE} {`, ...proxied("workspace_live"), "    }"] : []),
    "    location /universer-api/ {",
    ...proxied("workspace_collab"),
    "    }",
    "    location / {",
    ...proxied("workspace_api"),
    "    }",
    "}",
    "",
  ].join("\n");
}

/**
 * HAProxy 2.6 or later: the api backend checked by readiness, which turns false while a process drains, so HAProxy stops
 * sending to it before it stops; the collab backend hashed consistently on the unit; a request a process could not take
 * redispatched to another.
 */
export function haproxyConfig(routes: Routes, options: BalancerOptions = {}): string {
  const at = options.at ?? new Date();
  const collab = routes.collab.length ? routes.collab : routes.api;
  const servers = (endpoints: Routes["api"]) => endpoints.length
    ? names(endpoints).map((endpoint) => `    server ${endpoint.label} ${endpoint.address} check inter 2s fall 2 rise 2`)
    : ["    # No process serves this now."];
  const common = [
    "    option httpchk GET /workspace-api/health/ready",
    "    http-check expect status 200",
    "    option redispatch",
    "    retries 3",
    "    retry-on conn-failure empty-response response-timeout 503",
    "    timeout tunnel 1h",
  ];
  const listen = options.listen ?? "80";
  return [
    ...header("haproxy", routes, at).map((line) => `# ${line}`),
    "",
    "defaults",
    "    mode http",
    "    timeout connect 5s",
    "    timeout client 1m",
    "    timeout server 1m",
    "",
    "frontend workspace",
    `    bind ${listen.includes(":") ? listen : `:${listen}`}`,
    "    option forwardfor",
    "    http-request set-header X-Forwarded-Proto http",
    "    acl collaboration path_beg /universer-api/",
    "    use_backend workspace_collab if collaboration",
    ...(routes.live?.length ? [`    use_backend workspace_live if { path ${LIVE_ROUTE} }`] : []),
    "    default_backend workspace_api",
    ...(routes.live?.length ? ["", "backend workspace_live", "    balance leastconn", ...common, ...servers(routes.live),
      ...names(routes.api).map(entry => `    server fallback-${entry.label} ${entry.address} backup check inter 2s fall 2 rise 2`)] : []),
    "",
    "backend workspace_api",
    "    balance roundrobin",
    ...common,
    ...servers(routes.api),
    "",
    "backend workspace_collab",
    "    # The unit a request is about, in its query or its path; else who asks, so that a session ticket is presented",
    "    # where it was given.",
    "    http-request set-var(txn.unit) url_param(unitID) if { url_param(unitID) -m found }",
    "    http-request set-var(txn.unit) path,regsub(^.*/(unit|object|history)/([A-Za-z0-9_-]+).*$,\\2) if !{ var(txn.unit) -m found } { path -m reg /(unit|object|history)/[A-Za-z0-9_-]+ }",
    "    http-request set-var(txn.unit) req.cook(__Host-ow_session) if !{ var(txn.unit) -m found } { req.cook(__Host-ow_session) -m found }",
    "    http-request set-var(txn.unit) req.cook(ow_session) if !{ var(txn.unit) -m found } { req.cook(ow_session) -m found }",
    "    http-request set-var(txn.unit) src if !{ var(txn.unit) -m found }",
    "    balance hash var(txn.unit)",
    "    hash-type consistent",
    ...common,
    ...servers(collab),
    "",
  ].join("\n");
}

export const balancerConfig = (kind: Balancer, routes: Routes, options?: BalancerOptions) => kind === "nginx" ? nginxConfig(routes, options) : haproxyConfig(routes, options);
