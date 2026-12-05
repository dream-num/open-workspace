import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { format } from "node:util";
import type { LogSettings } from "@open-workspace/server-core/config";

/*
 * The server's log (N7; docs/guides/operations.md, "Logs"): one line for each thing worth knowing, as JSON for a
 * collector or as text for a person, written with the platform's own code. Every line carries the time, the level,
 * a message, this machine's id and the process's roles; a line written while a request is handled carries its request
 * id, the id the answer's `x-request-id` gives back and the audit record of each capability it called keeps.
 *
 * What a line never carries: a request's address beyond its route, its headers, its body, the caller's network
 * address, a value a person typed, or a secret. Fields are ids, routes, codes, counts and durations; an error is its
 * type, code, message and stack, never the driver's `detail`, which may quote a row. What still looks like a secret,
 * a password in an address or a bearer token, is masked before the line is written (`mask`).
 */

export const logLevels = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof logLevels)[number];
export type LogFields = Record<string, unknown>;

export interface Logger {
  error(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  debug(message: string, fields?: LogFields): void;
  /** Whether a line of this level is written at all, so that what is costly to make is not made for nothing. */
  enabled(level: LogLevel): boolean;
  /** The same log, with fields every line adds. */
  with(fields: LogFields): Logger;
}

/** The ids a request may bring in `x-request-id`: short, and nothing a log or a header could be confused by. */
export const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The request being handled, for the lines written while it is: set when it arrives, before any module sees it. */
const current = new AsyncLocalStorage<{ requestId: string }>();
export const currentRequestId = () => current.getStore()?.requestId;

const rank: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

/** What looks like a secret in a line: a password in an address, a bearer token, a join/embed/webhook secret, a session cookie. */
export function mask(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s/@]*@/gi, "$1:***@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, "$1 ***")
    .replace(/\bowj_[A-Za-z0-9._-]+/g, "owj_***")
    .replace(/\bowe_[A-Za-z0-9_-]+/g, "owe_***")
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]+/g, "whsec_***")
    .replace(/(?:__Host-|__Secure-)?\b(ow_session|ow_[a-z_]+_session|ow_sign_in|ow_installation|ow_org_oidc|ow_org_saml|ow_bound)=[^;\s]+/g, "$1=***");
}

/** An error as a line may carry it: never a driver's `detail`, which may quote a row. */
export function errorFields(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error: { message: typeof error === "string" ? error : format("%o", error) } };
  const { code, retryable } = error as { code?: unknown; retryable?: unknown };
  return {
    error: {
      type: error.name, message: error.message,
      ...(typeof code === "string" || typeof code === "number" ? { code } : {}), ...(retryable === true ? { retryable } : {}),
      ...(error.stack ? { stack: error.stack } : {}),
    },
  };
}

const SENSITIVE_KEY = /^(password|passphrase|secret|client_?secret|access_?token|refresh_?token|id_?token|authorization|cookie|private_?key|api_?key)$/i;

/** A value fit for a line: what JSON cannot carry is said in words, and nothing nests deeper than four levels. */
function plain(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return mask(value);
  if (typeof value === "bigint") return String(value);
  if (value instanceof Error) return plain(errorFields(value).error, depth);
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
  if (depth >= 4) return "…";
  if (Array.isArray(value)) return value.slice(0, 50).map((entry) => plain(entry, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) { out[key] = "***"; continue; }
    const kept = plain(entry, depth + 1);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}

export interface LogOptions extends LogSettings {
  /** Where lines go: standard error for warnings and errors, standard output for the rest, unless given. */
  write?(line: string, level: LogLevel): void;
  /** The time; the machine's by default. */
  now?(): number;
}

const standardWrite = (line: string, level: LogLevel) => (level === "error" || level === "warn" ? process.stderr : process.stdout).write(`${line}\n`);

export function createLogger(options: LogOptions, bound: LogFields = {}): Logger {
  const write = options.write ?? standardWrite;
  const now = options.now ?? Date.now;
  const threshold = rank[options.level];
  const line = (level: LogLevel, message: string, fields: LogFields = {}) => {
    if (rank[level] > threshold) return;
    const requestId = currentRequestId();
    const all = plain({ ...bound, ...(requestId && !("requestId" in fields) ? { requestId } : {}), ...fields }) as LogFields;
    const time = new Date(now()).toISOString();
    if (options.format === "json") return write(JSON.stringify({ time, level, msg: mask(message), ...all }), level);
    const rest = Object.entries(all).filter(([key]) => key !== "error")
      .map(([key, value]) => `${key}=${typeof value === "string" && !/[\s"=]/.test(value) ? value : JSON.stringify(value)}`);
    const error = all.error as { stack?: string; message?: string } | undefined;
    write([time, level.toUpperCase().padEnd(5), mask(message), ...rest].join(" ") + (error ? `\n${error.stack ?? error.message ?? ""}` : ""), level);
  };
  return {
    error: (message, fields) => line("error", message, fields),
    warn: (message, fields) => line("warn", message, fields),
    info: (message, fields) => line("info", message, fields),
    debug: (message, fields) => line("debug", message, fields),
    enabled: (level) => rank[level] <= threshold,
    with: (fields) => createLogger(options, { ...bound, ...fields }),
  };
}

/** A log that writes nothing, for what is given none. */
export const silent: Logger = { error() {}, warn() {}, info() {}, debug() {}, enabled: () => false, with: () => silent };

/**
 * The log as Fastify asks for one (`loggerInstance`), with pino's shape: `log.error(error)`, `log.info({ fields }, "message")`
 * or `log.warn("message")`. Fastify's own request lines are turned off (`disableRequestLogging`): `observeRequests` writes
 * one line per request instead. What Fastify adds that could carry a person's data, the request and the reply, is left out.
 */
export function fastifyLogger(log: Logger): FastifyLog {
  const call = (level: LogLevel) => (first?: unknown, second?: unknown, ...rest: unknown[]) => {
    if (!log.enabled(level)) return;
    if (first instanceof Error) return log[level](typeof second === "string" ? second : first.message, errorFields(first));
    if (first && typeof first === "object") {
      const { req: _req, res: _res, request: _request, reply: _reply, err, error, reqId, ...fields } = first as Record<string, unknown>;
      const failure = err ?? error;
      const message = typeof second === "string" ? format(second, ...rest) : failure instanceof Error ? failure.message : "";
      return log[level](message, { ...fields, ...(typeof reqId === "string" ? { requestId: reqId } : {}), ...(failure !== undefined ? errorFields(failure) : {}) });
    }
    // pino's callers pass fewer arguments than the shape allows: what was not passed is not written as "undefined".
    const given = [first, second, ...rest];
    while (given.length > 1 && given[given.length - 1] === undefined) given.pop();
    log[level](format(...given));
  };
  const made: FastifyLog = {
    level: "info",
    fatal: call("error"), error: call("error"), warn: call("warn"), info: call("info"), debug: call("debug"), trace: call("debug"), silent: () => {},
    child: (bindings: Record<string, unknown>) => {
      const { reqId, ...rest } = bindings ?? {};
      return fastifyLogger(log.with({ ...rest, ...(typeof reqId === "string" ? { requestId: reqId } : {}) }));
    },
  };
  return made;
}
export interface FastifyLog {
  level: string;
  fatal(...input: unknown[]): void;
  error(...input: unknown[]): void;
  warn(...input: unknown[]): void;
  info(...input: unknown[]): void;
  debug(...input: unknown[]): void;
  trace(...input: unknown[]): void;
  silent(...input: unknown[]): void;
  child(bindings: Record<string, unknown>): FastifyLog;
}

/** The route a request was matched to, as Fastify names it, kept on the request for the line written when it ends. */
export const ROUTE = Symbol("workspace.route");
export type Routed = IncomingMessage & { [ROUTE]?: string };

export interface RequestEnd {
  requestId: string;
  method: string;
  /** The route's pattern, never the address asked for, which may hold a file's name or a token. */
  route: string;
  /** The answer's status; 0 when the client went away first. */
  status: number;
  seconds: number;
}

/**
 * Every request and upgrade the server takes, before anything else does, the Univer Server SDK's own among them: a
 * request id given to each (the one a proxy in front sent in `x-request-id`, when it is one, so that one id follows a
 * request through every machine), the id kept for every line written while it is handled, and `ended` told when its
 * answer is sent. `routeOf` names a route Fastify did not match, such as collaboration's.
 */
export function observeRequests(server: Server, options: {
  routeOf(request: Routed): string; started?(): void; ended(end: RequestEnd): void; upgraded?(request: IncomingMessage, socket: NodeJS.EventEmitter): void;
}) {
  const emit = server.emit;
  server.emit = function (this: Server, event: string | symbol, ...input: unknown[]) {
    if (event !== "request" && event !== "upgrade") return (emit as (this: Server, event: string | symbol, ...rest: unknown[]) => boolean).call(this, event, ...input);
    const request = input[0] as Routed;
    const given = request.headers["x-request-id"];
    const requestId = typeof given === "string" && REQUEST_ID.test(given) ? given : randomUUID();
    // Fastify's genReqId reads it from here, so that its id and this one are the same.
    request.headers["x-request-id"] = requestId;
    if (event === "upgrade") options.upgraded?.(request, input[1] as NodeJS.EventEmitter);
    else {
      const started = process.hrtime.bigint();
      options.started?.();
      const response = input[1] as ServerResponse;
      let told = false;
      const tell = () => {
        if (told) return;
        told = true;
        options.ended({
          requestId, method: request.method ?? "GET", route: options.routeOf(request), status: response.writableFinished ? response.statusCode : 0,
          seconds: Number(process.hrtime.bigint() - started) / 1e9,
        });
      };
      response.once("finish", tell).once("close", tell);
    }
    return current.run({ requestId }, () => (emit as (this: Server, event: string | symbol, ...rest: unknown[]) => boolean).call(this, event, ...input));
  } as typeof server.emit;
}

/**
 * In a process whose log is JSON, what anything writes with `console` becomes a line of the log too, so that a
 * collector reads every line the same way. Answers the function that puts `console` back.
 */
export function logConsole(log: Logger): () => void {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const lineOf = (input: unknown[]) => {
    const failure = input.find((entry) => entry instanceof Error);
    return { message: format(...input.filter((entry) => entry !== failure)), fields: failure ? errorFields(failure) : {} };
  };
  const to = (level: LogLevel) => (...input: unknown[]) => { const { message, fields } = lineOf(input); log[level](message, fields); };
  console.log = to("info");
  console.info = to("info");
  console.warn = to("warn");
  console.error = to("error");
  console.debug = to("debug");
  return () => Object.assign(console, saved);
}
