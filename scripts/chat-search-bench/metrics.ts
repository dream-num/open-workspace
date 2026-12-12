import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { currentRequestId } from "../../apps/api/src/logs.ts";
import type { ChatMessage } from "../../modules/chat/contracts/index.ts";
import type { ChatRepository } from "../../modules/chat/server/repository.ts";
import type { SearchReplicas } from "../../platform/server-core/src/search-replicas.ts";

type Distribution = (values: number[]) => { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number };
type Call = <T>(name: string, input: object) => Promise<T>;

// Read only the dedicated PostgreSQL service's cgroup, including its background workers.
// io.stat reports block I/O charged by the kernel, not logical reads served by the page cache.
async function postgresCounters() {
  const directory = process.env.CHAT_BENCH_PG_CGROUP;
  if (!directory) return;
  const [cpu, io] = await Promise.all([readFile(join(directory, "cpu.stat"), "utf8"), readFile(join(directory, "io.stat"), "utf8")]);
  const usage = /^usage_usec (\d+)$/m.exec(cpu);
  assert.ok(usage, "PostgreSQL cgroup must expose processor usage");
  const bytes = (field: RegExp) => Array.from(io.matchAll(field)).reduce((sum, match) => sum + Number(match[1]), 0);
  return { at: performance.now(), cpuUs: Number(usage[1]), readBytes: bytes(/\brbytes=(\d+)/g), writeBytes: bytes(/\bwbytes=(\d+)/g) };
}

async function postgresDelta(start: Awaited<ReturnType<typeof postgresCounters>>) {
  if (!start) return null;
  const end = await postgresCounters();
  assert.ok(end && end.cpuUs >= start.cpuUs && end.readBytes >= start.readBytes && end.writeBytes >= start.writeBytes);
  const elapsedMs = end.at - start.at;
  const cpuMs = (end.cpuUs - start.cpuUs) / 1000;
  return { elapsedMs, cpuMs, meanCores: cpuMs / elapsedMs, readBytes: end.readBytes - start.readBytes, writeBytes: end.writeBytes - start.writeBytes };
}

type Phase = "scope" | "candidates" | "messageLookup" | "visibility";
interface Sample {
  start: number;
  end?: number;
  spans: { phase: Phase; start: number; end: number }[];
}

function phases(sample: Sample) {
  assert.ok(sample.end, "the HTTP search must finish before collecting its timings");
  const values = { scope: 0, candidates: 0, messageLookup: 0, renderAndFilter: 0, visibility: 0, other: 0, server: sample.end - sample.start };
  let last = sample.start;
  let afterLookup = false;
  for (const span of sample.spans.sort((a, b) => a.start - b.start)) {
    // Result assembly includes eligibility, body and attachment reads, and the final role lookup.
    // The final membership and message checks overlap, so charge their union only once.
    const gap = Math.max(0, span.start - last);
    if (afterLookup) values.renderAndFilter += gap;
    else values.other += gap;
    values[span.phase] += Math.max(0, span.end - Math.max(last, span.start));
    afterLookup = span.phase === "messageLookup";
    last = Math.max(last, span.end);
  }
  values.other += sample.end - last;
  assert.ok(sample.spans.some(s => s.phase === "candidates"), "the measured request must reach the candidate provider");
  return values;
}

/** Observe the injected repository after selecting a backend. The HTTP logger supplies a distinct ID per request. */
export function startMetrics(repository: ChatRepository, server: Server, distribution: Distribution, replicas?: SearchReplicas) {
  let active: Map<string, Sample> | undefined;
  function track(request: IncomingMessage, response: ServerResponse) {
    if (!active || request.url !== "/workspace-api/capabilities/chat.message.search") return;
    const id = currentRequestId();
    assert.ok(id);
    const sample: Sample = { start: performance.now(), spans: [] };
    active.set(id, sample);
    response.once("finish", () => { sample.end = performance.now(); });
  }
  function measure<A extends unknown[], R>(phase: Phase, method: (...args: A) => Promise<R>) {
    return async (...args: A) => {
      const sample = active?.get(currentRequestId() ?? "");
      if (!sample) return method.apply(repository, args);
      const start = performance.now();
      const result = await method.apply(repository, args);
      sample.spans.push({ phase, start, end: performance.now() });
      return result;
    };
  }
  const { conversationMembership, activeConversationMemberships, messagesByEvents, messagesById, searchProviderEvents } = repository;
  const query = replicas?.query;
  if (replicas && query) replicas.query = measure("candidates", query.bind(replicas)) as SearchReplicas["query"];
  repository.conversationMembership = measure("scope", conversationMembership);
  const initialScope = measure("scope", activeConversationMemberships);
  const recheck = measure("visibility", activeConversationMemberships);
  repository.activeConversationMemberships = (...args) => (args[2] ? recheck : initialScope)(...args);
  repository.searchProviderEvents = measure("candidates", searchProviderEvents);
  repository.messagesByEvents = measure("messageLookup", messagesByEvents);
  repository.messagesById = measure("visibility", messagesById);
  server.prependListener("request", track);
  return {
    async begin() {
      assert.equal(active, undefined);
      const start = await postgresCounters();
      const samples = new Map<string, Sample>();
      active = samples;
      return {
        discard() { active = undefined; },
        async finish(times: number[]) {
          active = undefined;
          const postgres = await postgresDelta(start);
          assert.equal(samples.size, times.length);
          const rows = Array.from(samples.values(), phases);
          const summary = (phase: keyof ReturnType<typeof phases>) => distribution(rows.map(row => row[phase]));
          return { postgres, phases: {
            scope: summary("scope"), candidates: summary("candidates"), messageLookup: summary("messageLookup"),
            renderAndFilter: summary("renderAndFilter"), visibility: summary("visibility"), other: summary("other"), server: summary("server"),
          } };
        },
      };
    },
    close() {
      active = undefined;
      server.off("request", track);
      if (replicas && query) replicas.query = query;
      Object.assign(repository, { conversationMembership, activeConversationMemberships, messagesByEvents, messagesById, searchProviderEvents });
    },
  };
}

/** Compare identical paced writes with and without sustained cross-room searches. Keep the native tailer active in both. */
export async function writeLoad(options: {
  conversation: string; writer: Call; reader: Call; publish?: () => Promise<void>; distribution: Distribution; terms: readonly string[];
}) {
  const { conversation, writer, reader, publish, distribution, terms } = options;
  const writes = 24, writeIntervalMs = 200;
  const search = async (query: string) => (await reader<{ results: ChatMessage[] }>("chat.message.search", { query, limit: 20 })).results.map(row => row.id);
  assert.ok(terms.length > 0);
  const expected: string[][] = [];
  for (const term of terms) expected.push(await search(term));

  async function round(concurrency: number) {
    const writeMs: number[] = [], searchMs: number[] = [];
    let stopped = false, issued = 0;
    async function send() {
      let next = performance.now();
      for (let i = 0; i < writes && !stopped; i++) {
        await wait(Math.max(0, next - performance.now()));
        const text = `capacitywrite ${concurrency} ${i}`;
        const started = performance.now();
        next = started + writeIntervalMs;
        const message = await writer<ChatMessage>("chat.message.send", { conversation, text });
        writeMs.push(performance.now() - started);
        assert.equal(message.text, text);
        assert.equal(message.conversation, conversation);
      }
      stopped = true;
    }
    async function load() {
      while (!stopped) {
        const index = issued++ % terms.length;
        const started = performance.now();
        const ids = await search(terms[index]);
        searchMs.push(performance.now() - started);
        assert.deepEqual(ids, expected[index], "unrelated concurrent writes must preserve the search results");
      }
    }
    async function tail() {
      while (publish && !stopped) {
        await publish();
        await wait(200);
      }
    }
    const counters = await postgresCounters();
    const start = performance.now();
    const jobs = [send, tail, ...Array.from({ length: concurrency }, () => load)];
    const results = await Promise.allSettled(jobs.map(async job => {
      try { await job(); } catch (error) { stopped = true; throw error; }
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    if (publish) await publish();
    const elapsedMs = performance.now() - start;
    assert.equal(writeMs.length, writes);
    return { concurrency, elapsedMs, writeResponse: distribution(writeMs), searchRequests: searchMs.length,
      searchResponse: searchMs.length ? distribution(searchMs) : null, postgres: await postgresDelta(counters) };
  }

  return { writes, writeIntervalMs, idle: await round(0), loaded: await round(8) };
}
