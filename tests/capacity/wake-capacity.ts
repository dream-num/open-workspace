/*
 * BP64 Step S.2 — 1-minute proactive Workspace Agent wake capacity benchmark.
 *
 * Runs on demand (and before a release), NOT in default CI. Exercises the real Copilot
 * wake engine (modules/copilot/server/work.ts, runs.ts, workspace-agent.ts, policy.ts),
 * real task queue (platform/server-core/src/tasks/queue.ts), and real database backends
 * (SQLite and/or PostgreSQL) across a simulated 1-hour window (60 one-minute ticks) for
 * 200 and 1,000 people with deterministic ordinary event traffic (~5% active wakes,
 * ~95% idle wakes) and concurrent interactive Copilot conversations.
 *
 * Usage:
 *   pnpm test:capacity
 *   pnpm test:capacity --engine both --people 200,1000 --ticks 60
 *   pnpm test:capacity --engine sqlite --people 50 --ticks 5 --json -
 *   pnpm test:capacity --no-model --engine both --people 50 --ticks 5 --json -
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { cpus, platform, arch, totalmem } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import type { CatalogEntry } from "../../platform/core/src/capability.ts";
import type { ExecutionContext } from "../../platform/core/src/context.ts";
import type { LocalizationContext } from "../../platform/core/src/localization.ts";
import type { TaskView } from "../../platform/core/src/task.ts";
import { WAKE_MIN_MINUTES_SETTING, WAKE_SCHEDULE_SETTING } from "../../modules/copilot/contracts/index.ts";
import { sealedSecrets } from "../../platform/server-core/src/config/secrets.ts";
import { createConfiguration, type ConfigurationService } from "../../platform/server-core/src/config/service.ts";
import type { Events } from "../../platform/server-core/src/events/bus.ts";
import type { GenerateInput, ModelService } from "../../platform/server-core/src/models.ts";
import { createTasks, type QueueDefinition, type TaskKind, type Tasks } from "../../platform/server-core/src/tasks/queue.ts";
import { openWorkspaceDatabase, type DatabaseKind } from "../../platform/database/src/open.ts";
import { removeTestDirectory } from "../../platform/database/src/testing/directory.ts";
import { startTestPostgres, type TestPostgres } from "../../platform/database/src/testing/postgres.ts";
import type { AgentProvider } from "../../modules/copilot/server/agent.ts";
import { createPolicy, policySettings } from "../../modules/copilot/server/policy.ts";
import { createRuns } from "../../modules/copilot/server/runs.ts";
import { createWork, QUEUE, WAKE, workSettings } from "../../modules/copilot/server/work.ts";
import { normalizeWakeSchedule, repeatIntervalMinutes } from "../../modules/copilot/server/wake-schedule.ts";
import { createAgents } from "../../modules/copilot/server/workspace-agent.ts";

const WORKSPACE = "default";
const WAKE_RULE = "FREQ=MINUTELY;INTERVAL=1";
const MINUTE_MS = 60_000;
const BASE_TIME = Date.UTC(2026, 11, 7, 9, 0, 0);

interface CliOptions {
  engines: DatabaseKind[];
  peopleList: number[];
  ticks: number;
  activeRate: number;
  triageActRate: number;
  modelMs: number;
  connection: number;
  interactive: number;
  interactiveBoundMs: number;
  concurrency?: number;
  orgShare?: number;
  pool: number;
  jsonOut?: string;
  quiet: boolean;
  noModel: boolean;
}

interface LatencyStats {
  count: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

interface ScenarioResult {
  engine: DatabaseKind;
  noModel: boolean;
  people: number;
  ticks: number;
  simulatedWindowMinutes: number;
  configuredScheduleInDb: boolean;
  queueConfig: {
    concurrency: number;
    organizationShare: number;
    pool?: number;
  };
  modelConfig: {
    modelMs: number;
    connectionSlots: number;
    activeRate: number;
    triageActRate: number;
  };
  wakes: {
    expected: number;
    completed: number;
    failed: number;
    idleWakes: number;
    idleWakesWithZeroCalls: number;
    activeWakes: number;
    skippedNoModel?: number;
  };
  modelCalls: {
    idleModelCalls: number;
    activeTriageCalls: number;
    activeAutonomousCalls: number;
    interactiveModelCalls: number;
  };
  queueDepth: {
    duePeak: number;
    dueP95: number;
    totalQueuedPeak: number;
    totalQueuedP95: number;
  };
  queueWaitMs: LatencyStats;
  idleWakeExecMs: LatencyStats;
  activeWakeExecMs: LatencyStats;
  tickWallMs: LatencyStats & {
    totalWallMs: number;
    wakesPerSec: number;
    minuteBudgetHeadroomRatio: number;
  };
  interactive: {
    baseline: LatencyStats;
    underLoad: LatencyStats;
    p95DeltaMs: number;
    modelSlotWaitP95Ms: number;
  };
  runtime: {
    eventLoopLagP50Ms: number;
    eventLoopLagP95Ms: number;
    eventLoopLagMaxMs: number;
    rssPeakMb: number;
    heapUsedPeakMb: number;
  };
}

interface BenchmarkReport {
  timestamp: string;
  environment: {
    os: string;
    arch: string;
    cpuModel: string;
    cpuCores: number;
    totalMemoryGb: number;
    nodeVersion: string;
    postgresVersion?: string;
  };
  results: ScenarioResult[];
}

function parseArgs(argv: string[]): CliOptions {
  let engineArg = process.env.WORKSPACE_TEST_DATABASE_URL?.trim() ? "both" : "sqlite";
  let peopleArg = "200,1000";
  let ticks = 60;
  let activeRate = 0.05;
  let triageActRate = 0.30;
  let modelMs = 15;
  let connection = 8;
  let interactive = 20;
  let interactiveBoundMs = 250;
  let concurrency: number | undefined;
  let orgShare: number | undefined;
  let pool = 20;
  let jsonOut: string | undefined;
  let quiet = false;
  let noModel = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === "--engine") engineArg = next();
    else if (arg === "--people") peopleArg = next();
    else if (arg === "--ticks") ticks = Number(next());
    else if (arg === "--active-rate") activeRate = Number(next());
    else if (arg === "--triage-act-rate") triageActRate = Number(next());
    else if (arg === "--model-ms") modelMs = Number(next());
    else if (arg === "--connection") connection = Number(next());
    else if (arg === "--interactive") interactive = Number(next());
    else if (arg === "--interactive-bound-ms") interactiveBoundMs = Number(next());
    else if (arg === "--concurrency") concurrency = Number(next());
    else if (arg === "--org-share") orgShare = Number(next());
    else if (arg === "--pool") pool = Number(next());
    else if (arg === "--json") jsonOut = next();
    else if (arg === "--quiet") quiet = true;
    else if (arg === "--no-model") noModel = true;
    else throw new Error(`Unknown option: ${arg}`);
  }

  const engines: DatabaseKind[] = engineArg === "both" ? ["sqlite", "postgres"]
    : engineArg === "sqlite" || engineArg === "postgres" ? [engineArg]
      : (() => { throw new Error(`Invalid --engine "${engineArg}" (expected sqlite, postgres, or both).`); })();
  const peopleList = peopleArg.split(",").map((part) => Number(part.trim())).filter((n) => Number.isInteger(n) && n > 0);
  if (!peopleList.length) throw new Error("At least one positive integer is required for --people.");
  if (!Number.isInteger(ticks) || ticks < 1) throw new Error("--ticks must be a positive integer.");
  return { engines, peopleList, ticks, activeRate, triageActRate, modelMs, connection, interactive, interactiveBoundMs, concurrency, orgShare, pool, jsonOut, quiet, noModel };
}

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function summarize(values: readonly number[]): LatencyStats {
  if (!values.length) return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
  return {
    count: sorted.length,
    meanMs: round(sum / sorted.length),
    p50Ms: round(at(0.5)),
    p95Ms: round(at(0.95)),
    maxMs: round(sorted[sorted.length - 1]),
  };
}

function percentileInt(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
}

/** Deterministic PRNG (Mulberry32) so active wake selection is identical across engines and reruns. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sampleEvents = [
  { name: "mail.message.received", summary: "Customer replied on Q4 renewal terms." },
  { name: "drive.file.commented", summary: "Teammate requested review on budget sheet." },
  { name: "chat.message.mentioned", summary: "Mentioned in #ops regarding rollout timeline." },
  { name: "calendar.event.updated", summary: "Design review moved 30 minutes later." },
] as const;

async function readPostgresVersion(url: string): Promise<string | undefined> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    const res = await client.query<{ server_version: string }>("SHOW server_version");
    return res.rows[0]?.server_version;
  } catch {
    return undefined;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function runScenario(engine: DatabaseKind, people: number, options: CliOptions, postgres?: TestPostgres): Promise<ScenarioResult> {
  const dataDir = mkdtempSync(join(tmpdir(), `ow-wake-cap-${engine}-${people}-`));
  const url = engine === "postgres" ? await postgres!.database() : undefined;
  const database = await openWorkspaceDatabase(engine, {
    directory: dataDir,
    ...(url ? { url, pool: options.pool } : {}),
  });

  const lagHistogram = monitorEventLoopDelay({ resolution: 10 });
  lagHistogram.enable();
  let rssPeakBytes = process.memoryUsage().rss;
  let heapPeakBytes = process.memoryUsage().heapUsed;
  const sampleMemory = () => {
    const usage = process.memoryUsage();
    if (usage.rss > rssPeakBytes) rssPeakBytes = usage.rss;
    if (usage.heapUsed > heapPeakBytes) heapPeakBytes = usage.heapUsed;
  };

  let tasksToStop: Tasks | undefined;
  let runsToClose: ReturnType<typeof createRuns> | undefined;

  try {
    let simNow = BASE_TIME;
    const now = () => simNow;

    // Track which people have new events in the current simulated tick so ANY model call
    // on behalf of an idle person is caught immediately.
    let activePeopleThisTick = new Set<string>();
    let triageCounter = 0;

    // Deterministic priority-queued stand-in model: interactive strictly preempts batch.
    const waitingSlots: { priority: "interactive" | "batch"; queuedAt: number; start: (waitMs: number) => void }[] = [];
    let busySlots = 0;
    const interactiveSlotWaits: number[] = [];
    const modelCalls = {
      idleModelCalls: 0,
      activeTriageCalls: 0,
      activeAutonomousCalls: 0,
      interactiveModelCalls: 0,
    };

    const acquireSlot = (priority: "interactive" | "batch") => new Promise<number>((resolve) => {
      waitingSlots.push({ priority, queuedAt: performance.now(), start: resolve });
      pumpSlots();
    });
    const pumpSlots = () => {
      while (busySlots < options.connection && waitingSlots.length) {
        const nextInteractive = waitingSlots.findIndex((entry) => entry.priority === "interactive");
        const [taken] = waitingSlots.splice(nextInteractive >= 0 ? nextInteractive : 0, 1);
        busySlots++;
        taken.start(performance.now() - taken.queuedAt);
      }
    };

    const models = (options.noModel ? {
      async generate() {
        throw new Error("Model generate() must never be called when --no-model is active.");
      },
      async configured() {
        return false;
      },
      async available() {
        return { state: "not_configured" as const, reason: "No model configured." };
      },
    } : {
      async generate(input: GenerateInput, context?: ExecutionContext) {
        const priority = input.priority ?? (input.use === "copilot.chat" ? "interactive" : "batch");
        const waitMs = await acquireSlot(priority);
        try {
          if (priority === "interactive") {
            modelCalls.interactiveModelCalls++;
            interactiveSlotWaits.push(waitMs);
          } else {
            const actorId = context?.actor.id ?? "";
            if (!activePeopleThisTick.has(actorId)) {
              modelCalls.idleModelCalls++;
            }
            if (input.output) modelCalls.activeTriageCalls++;
            else modelCalls.activeAutonomousCalls++;
          }
          if (options.modelMs > 0) await sleep(options.modelMs);
          if (input.output) {
            // Deterministic evenly distributed triage decision (~triageActRate act:true, remainder act:false).
            const shouldAct = ((triageCounter++ * 37) % 100) < Math.round(options.triageActRate * 100);
            return {
              text: "",
              output: shouldAct
                ? { act: true, task: "Prepare a concise follow-up note for the person." }
                : { act: false, task: "" },
              toolCalls: [],
              finish: "stop" as const,
              usage: {},
            };
          }
          return { text: "Checked and noted.", toolCalls: [], finish: "stop" as const, usage: {} };
        } finally {
          busySlots--;
          pumpSlots();
        }
      },
      async configured() {
        return true;
      },
      async available() {
        return { state: "ready" as const };
      },
    }) as unknown as ModelService;

    const baseConfiguration = createConfiguration({
      definitions: [...policySettings, ...workSettings],
      repository: database.config,
      secrets: sealedSecrets(database.config, Buffer.alloc(32)),
      deployment: { values: new Map(), unknown: [] },
    });

    // Enable 1-minute scheduled wakes cleanly via K.7 (`WAKE_MIN_MINUTES_SETTING = 1`, then `WAKE_SCHEDULE_SETTING`).
    await baseConfiguration.change(WAKE_MIN_MINUTES_SETTING, "organization", { organization: WORKSPACE }, {
      value: 1, expectedVersion: 0, actor: "admin",
    });
    await baseConfiguration.change(WAKE_SCHEDULE_SETTING, "organization", { organization: WORKSPACE }, {
      value: WAKE_RULE, expectedVersion: 0, actor: "admin",
    });
    const storedSchedule = await baseConfiguration.value<string>(WAKE_SCHEDULE_SETTING, { organization: WORKSPACE });
    const configuredScheduleInDb = storedSchedule === normalizeWakeSchedule(WAKE_RULE) && repeatIntervalMinutes(storedSchedule) === 1;
    const configuration: ConfigurationService = baseConfiguration;

    const freeBusy = { id: "calendar.freebusy.query" };
    const registry = {
      definitions: () => [freeBusy],
      catalog: async () => [] as CatalogEntry[],
      register() {},
      async execute(_id: string, _input: unknown, context: ExecutionContext) {
        return {
          calendars: [{
            person: context.actor.id,
            workingHours: {
              calendar: "c", version: 1, timeZone: "UTC",
              workingDays: [1, 2, 3, 4, 5, 6, 7],
              hours: [{ start: "00:00", end: "23:59" }],
            },
          }],
        };
      },
    } as never;

    const policy = createPolicy(configuration, () => "write");
    const events = {
      subscribe() {},
      definitions: () => [],
      async publish() {},
      listen() { return () => {}; },
    } as unknown as Events;

    // Instrumentation for every wake task execution.
    let tickDispatchWallMs = 0;
    let tickCompleted = 0;
    let tickResolve: (() => void) | undefined;
    let expectedCompletedThisTick = people;
    let completedWakes = 0;
    let failedWakes = 0;
    let idleWakes = 0;
    let idleWakesWithZeroCalls = 0;
    let activeWakes = 0;
    let skippedNoModelWakes = 0;
    const queueWaitSamples: number[] = [];
    const idleWakeExecSamples: number[] = [];
    const activeWakeExecSamples: number[] = [];
    let effectiveQueueConfig: QueueDefinition = {
      name: QUEUE, concurrency: 4, timeoutMs: 10 * MINUTE_MS,
      maxWaiting: 100_000, maxWaitingPerOrganization: 20_000, organizationShare: 2,
    };

    const baseTasks = createTasks({
      repository: database.work.tasks,
      now,
      onEnded(task: TaskView) {
        if (task.kind !== WAKE) return;
        const actorId = task.actor.id;
        const wasActive = activePeopleThisTick.has(actorId);
        if (task.state === "done") {
          completedWakes++;
          const out = task.output as { calls?: number; skipped?: string } | undefined;
          if (options.noModel && out?.skipped === "No model configured.") {
            skippedNoModelWakes++;
          }
          if (!wasActive) {
            idleWakes++;
            if ((out?.calls ?? 0) === 0 && (options.noModel || !out?.skipped)) idleWakesWithZeroCalls++;
          } else {
            activeWakes++;
          }
        } else {
          failedWakes++;
        }
        tickCompleted++;
        if (tickCompleted >= expectedCompletedThisTick && tickResolve) {
          const done = tickResolve;
          tickResolve = undefined;
          done();
        }
      },
    });

    const tasks: Tasks = {
      ...baseTasks,
      defineQueue(queue: QueueDefinition) {
        const applied: QueueDefinition = queue.name === QUEUE ? {
          ...queue,
          ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
          ...(options.orgShare !== undefined ? { organizationShare: options.orgShare } : {}),
        } : queue;
        if (queue.name === QUEUE) effectiveQueueConfig = applied;
        baseTasks.defineQueue(applied);
      },
      define(kind: TaskKind) {
        if (kind.kind !== WAKE) {
          baseTasks.define(kind);
          return;
        }
        baseTasks.define({
          ...kind,
          async run(input, run) {
            const started = performance.now();
            queueWaitSamples.push(Math.max(0, started - tickDispatchWallMs));
            const wasActive = activePeopleThisTick.has(run.context.actor.id);
            try {
              return await kind.run(input, run);
            } finally {
              const elapsed = performance.now() - started;
              if (wasActive) activeWakeExecSamples.push(elapsed);
              else idleWakeExecSamples.push(elapsed);
            }
          },
        });
      },
    };

    const agents = createAgents({ repository: database.copilot, configuration, policy, now });
    const work = createWork({
      repository: database.copilot,
      registry,
      models,
      configuration,
      agents,
      tasks,
      events,
      now,
    });

    const provider = (via: () => ModelService): AgentProvider => ({
      id: "capacity-standin",
      supports: { streaming: true, tools: true, state: false, cancel: true, resume: false },
      start(task) {
        const done = via().generate(
          { use: task.use, messages: [{ role: "user", content: task.prompt }] },
          task.context,
        ).then(
          () => ({ answer: "Done.", state: "done" as const }),
          (error: Error) => ({ answer: "", state: "failed" as const, error: error.message }),
        );
        return { steer() {}, abort() {}, done };
      },
    });

    const profile = {
      version: "p1",
      items: {
        name: { source: "default" },
        language: { source: "default" },
        style: { value: "balanced", source: "default" },
        instructions: { source: "default" },
      },
      organization: { protocol: 1, scope: "organization", version: "0", owner: WORKSPACE },
      person: { protocol: 1, scope: "person", version: "0", owner: "p" },
    };

    const runs = createRuns({
      repository: database.copilot,
      registry,
      contexts: {} as never,
      profiles: { inEffect: async () => profile } as never,
      provider: provider(() => models),
      backgroundProvider: provider(() => work.budgeted),
      agents,
      policy,
      work,
      now,
      settings: async () => ({ maxTurns: 10, retentionDays: 548 }),
    });
    work.attach(runs);
    work.define();
    tasksToStop = tasks;
    runsToClose = runs;

    const utc = { timeZone: "UTC", uiLocale: "en-US" } as unknown as LocalizationContext;
    const contexts: ExecutionContext[] = Array.from({ length: people }, (_, idx) => ({
      workspace: WORKSPACE,
      role: "member",
      actor: { id: `p${String(idx).padStart(4, "0")}`, name: `Person ${idx}`, kind: "person" },
      scopes: ["read", "write"],
      channel: "http",
      requestId: `seed-${idx}`,
      localization: utc,
    }));

    // Seed all people's Workspace Agents and plan their initial 1-minute staggered wakes.
    for (let i = 0; i < people; i++) {
      await agents.ensure(contexts[i]);
      await work.plan(contexts[i], simNow, false);
    }

    /** Run one interactive conversation on Copilot (interactive priority) and return wall ms. */
    async function converse(index: number): Promise<number> {
      const ctx = contexts[index % people];
      const started = performance.now();
      const run = await runs.start({ prompt: "Summarize my upcoming afternoon agenda." }, ctx);
      const controller = new AbortController();
      for await (const _event of runs.follow(run.id, 0, ctx, controller.signal)) {
        // Consume until run ends.
      }
      return performance.now() - started;
    }

    // Measure interactive latency baseline with zero background wake load (skipped in --no-model mode).
    const interactiveBaseline: number[] = [];
    if (!options.noModel) {
      for (let i = 0; i < options.interactive; i++) {
        interactiveBaseline.push(await converse(i));
      }
    }
    interactiveSlotWaits.length = 0;

    // Distribute interactive calls across simulated ticks so they execute concurrently with wake draining.
    const interactivePerTick = new Map<number, number>();
    if (!options.noModel) {
      for (let i = 0; i < options.interactive; i++) {
        const targetTick = Math.floor((i * options.ticks) / options.interactive);
        interactivePerTick.set(targetTick, (interactivePerTick.get(targetTick) ?? 0) + 1);
      }
    }

    const rng = mulberry32(20261207 ^ people);
    const activeCountPerTick = Math.max(1, Math.round(people * options.activeRate));
    const dueDepthSamples: number[] = [];
    const totalQueuedSamples: number[] = [];
    const tickWallSamples: number[] = [];
    const interactiveUnderLoad: number[] = [];
    let interactiveIndex = 0;

    const benchStarted = performance.now();
    tasks.start(5);

    const contextById = new Map(contexts.map((ctx) => [ctx.actor.id, ctx]));
    let expectedTotalWakes = 0;

    for (let tick = 0; tick < options.ticks; tick++) {
      // Pick distinct active people deterministically for this simulated minute.
      const activeSet = new Set<string>();
      const startOffset = Math.floor(rng() * people);
      const stride = people > 1 ? 7 : 1;
      for (let k = 0; activeSet.size < activeCountPerTick && k < people * 2; k++) {
        const idx = (startOffset + k * stride) % people;
        activeSet.add(contexts[idx].actor.id);
      }
      activePeopleThisTick = activeSet;

      // Seed ordinary event traffic for active people before the minute tick fires.
      let eventSeq = 0;
      for (const personId of activeSet) {
        const template = sampleEvents[(tick + eventSeq++) % sampleEvents.length];
        await database.copilot.addInbox({
          workspace: WORKSPACE,
          person: personId,
          id: `evt-${tick}-${personId}`,
          at: simNow + 5_000,
          source: { kind: "event", name: template.name, id: `src-${tick}-${personId}` },
          text: JSON.stringify({ type: template.name, summary: template.summary }),
        });
        // In --no-model mode, scheduled wakes stop self-rescheduling after tick 0; enqueue event wakes on later ticks
        // to prove incoming event traffic also completes with zero model calls and zero failures.
        if (options.noModel && tick > 0) {
          const personCtx = contextById.get(personId)!;
          await tasks.enqueue(WAKE, { person: personId, reason: "event" }, personCtx, {
            runAfter: simNow + 5_000,
            priority: "batch",
            idempotencyKey: `nomodel-evt:${personId}:${tick}`,
          });
        }
      }

      // Sample queue depth BEFORE advancing simNow so the live worker timer cannot
      // claim or finish any of this tick's due wakes before tickCompleted is armed.
      const statsBefore = (await tasks.stats()).find((s) => s.queue.name === QUEUE);
      const queuedBefore = (statsBefore?.counts.queued ?? 0) + (statsBefore?.counts.running ?? 0);
      totalQueuedSamples.push(queuedBefore);
      dueDepthSamples.push(queuedBefore);

      tickCompleted = 0;
      expectedCompletedThisTick = options.noModel ? (tick === 0 ? people : activeSet.size) : people;
      expectedTotalWakes += expectedCompletedThisTick;
      let tickTimer: NodeJS.Timeout | undefined;
      const allDone = new Promise<void>((resolve, reject) => {
        tickResolve = () => {
          if (tickTimer) { clearTimeout(tickTimer); tickTimer = undefined; }
          resolve();
        };
        tickTimer = setTimeout(() => {
          tickResolve = undefined;
          reject(new Error(`Tick ${tick} timed out on ${engine}/${people}: completed ${tickCompleted}/${expectedCompletedThisTick}`));
        }, 180_000);
        tickTimer.unref?.();
      });
      tickDispatchWallMs = performance.now();

      // Advance simulated clock by 1 minute AFTER arming tickCompleted & allDone.
      simNow += MINUTE_MS;
      void tasks.tick();

      // Fire interactive user conversations concurrently while background wakes are actively draining.
      const interactiveThisTick = interactivePerTick.get(tick) ?? 0;
      const interactivePromise = interactiveThisTick > 0
        ? (async () => {
          for (let k = 0; k < interactiveThisTick; k++) {
            interactiveUnderLoad.push(await converse(interactiveIndex++));
          }
        })()
        : Promise.resolve();

      try {
        await Promise.all([allDone, interactivePromise]);
      } finally {
        if (tickTimer) { clearTimeout(tickTimer); tickTimer = undefined; }
        tickResolve = undefined;
      }
      await tasks.idle();

      const tickElapsed = performance.now() - tickDispatchWallMs;
      tickWallSamples.push(tickElapsed);
      sampleMemory();
      if (!options.quiet && (tick + 1) % 15 === 0) {
        process.stderr.write(`[wake-capacity] Progress engine=${engine} people=${people}: tick ${tick + 1}/${options.ticks} (${round(tickElapsed)}ms)\n`);
      }
    }

    const totalWallMs = performance.now() - benchStarted;
    await tasks.stop();

    const tickStats = summarize(tickWallSamples);
    const baselineStats = summarize(interactiveBaseline);
    const underLoadStats = summarize(interactiveUnderLoad);
    const slotWaitStats = summarize(interactiveSlotWaits);

    const result: ScenarioResult = {
      engine,
      noModel: options.noModel,
      people,
      ticks: options.ticks,
      simulatedWindowMinutes: options.ticks,
      configuredScheduleInDb,
      queueConfig: {
        concurrency: effectiveQueueConfig.concurrency,
        organizationShare: effectiveQueueConfig.organizationShare,
        ...(engine === "postgres" ? { pool: options.pool } : {}),
      },
      modelConfig: {
        modelMs: options.modelMs,
        connectionSlots: options.connection,
        activeRate: options.activeRate,
        triageActRate: options.triageActRate,
      },
      wakes: {
        expected: expectedTotalWakes,
        completed: completedWakes,
        failed: failedWakes,
        idleWakes,
        idleWakesWithZeroCalls,
        activeWakes,
        ...(options.noModel ? { skippedNoModel: skippedNoModelWakes } : {}),
      },
      modelCalls,
      queueDepth: {
        duePeak: Math.max(0, ...dueDepthSamples),
        dueP95: percentileInt(dueDepthSamples, 0.95),
        totalQueuedPeak: Math.max(0, ...totalQueuedSamples),
        totalQueuedP95: percentileInt(totalQueuedSamples, 0.95),
      },
      queueWaitMs: summarize(queueWaitSamples),
      idleWakeExecMs: summarize(idleWakeExecSamples),
      activeWakeExecMs: summarize(activeWakeExecSamples),
      tickWallMs: {
        ...tickStats,
        totalWallMs: round(totalWallMs),
        wakesPerSec: round(completedWakes / (totalWallMs / 1000)),
        minuteBudgetHeadroomRatio: round(MINUTE_MS / Math.max(1, tickStats.p95Ms)),
      },
      interactive: {
        baseline: baselineStats,
        underLoad: underLoadStats,
        p95DeltaMs: round(underLoadStats.p95Ms - baselineStats.p95Ms),
        modelSlotWaitP95Ms: slotWaitStats.p95Ms,
      },
      runtime: {
        eventLoopLagP50Ms: round(lagHistogram.percentile(50) / 1e6),
        eventLoopLagP95Ms: round(lagHistogram.percentile(95) / 1e6),
        eventLoopLagMaxMs: round(lagHistogram.max / 1e6),
        rssPeakMb: round(rssPeakBytes / (1024 * 1024), 1),
        heapUsedPeakMb: round(heapPeakBytes / (1024 * 1024), 1),
      },
    };

    // Hard S.2 / P.3 assertions.
    assert.equal(result.configuredScheduleInDb, true, `${engine}/${people}: K.7 1-minute wake schedule must be stored directly in database config`);
    assert.equal(result.modelCalls.idleModelCalls, 0, `${engine}/${people}: idle wakes must make strictly zero model calls`);
    assert.equal(result.wakes.failed, 0, `${engine}/${people}: wake tasks must not fail`);
    assert.equal(result.wakes.completed, expectedTotalWakes, `${engine}/${people}: every scheduled/event wake must complete`);
    assert.ok(result.tickWallMs.p95Ms < MINUTE_MS, `${engine}/${people}: p95 per-minute tick (${result.tickWallMs.p95Ms} ms) exceeded the 60,000 ms minute budget`);
    if (options.noModel) {
      assert.equal(result.modelCalls.activeTriageCalls, 0, `${engine}/${people}: --no-model must make strictly zero triage model calls`);
      assert.equal(result.modelCalls.activeAutonomousCalls, 0, `${engine}/${people}: --no-model must make strictly zero autonomous model calls`);
      assert.equal(result.modelCalls.interactiveModelCalls, 0, `${engine}/${people}: --no-model must make strictly zero interactive model calls`);
      assert.equal(result.wakes.skippedNoModel, result.wakes.completed, `${engine}/${people}: every wake in --no-model mode must skip cleanly without a model`);
      const residual = await database.work.tasks.list({ workspace: WORKSPACE, limit: 500 });
      const activeResidual = residual.filter((task) => ["queued", "waiting", "retrying", "failed"].includes(task.state));
      assert.deepEqual(activeResidual, [], `${engine}/${people}: --no-model must leave zero queued/failed tasks`);
    } else {
      assert.equal(result.modelCalls.interactiveModelCalls, options.interactive * 2, `${engine}/${people}: interactive model calls must equal baseline + under-load interactive conversations (no stray chat calls)`);
      assert.equal(result.wakes.idleWakesWithZeroCalls, result.wakes.idleWakes, `${engine}/${people}: every idle wake must return calls === 0`);
      assert.ok(
        result.interactive.underLoad.p95Ms <= result.interactive.baseline.p95Ms + options.modelMs * 2 + options.interactiveBoundMs,
        `${engine}/${people}: interactive p95 (${result.interactive.underLoad.p95Ms} ms) degraded past baseline (${result.interactive.baseline.p95Ms} ms) + bound`,
      );
    }

    return result;
  } finally {
    lagHistogram.disable();
    await tasksToStop?.stop().catch(() => undefined);
    await runsToClose?.close().catch(() => undefined);
    await database.close().catch(() => undefined);
    removeTestDirectory(dataDir);
  }
}

function formatMarkdown(report: BenchmarkReport): string {
  const env = report.environment;
  const lines = [
    `# 1-Minute Proactive Wake Capacity Benchmark (${report.timestamp})`,
    "",
    `Hardware: ${env.cpuModel} (${env.cpuCores} cores, ${env.totalMemoryGb} GB RAM, ${env.os}/${env.arch}), Node ${env.nodeVersion}${env.postgresVersion ? `, PostgreSQL ${env.postgresVersion}` : ""}`,
    "",
    "| Engine | People | Wakes | Idle Model Calls | Queue Depth (Peak/p95) | Queue Wait p50 / p95 / max (ms) | Tick p95 (ms) | Headroom (60s/p95) | Throughput (wakes/s) | Interactive p95 Base -> Load (ms) | Event-Loop p95 (ms) | RSS Peak (MB) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of report.results) {
    lines.push(
      `| ${r.engine} | ${r.people} | ${r.wakes.completed} | ${r.modelCalls.idleModelCalls} | ${r.queueDepth.duePeak} / ${r.queueDepth.dueP95} | ${r.queueWaitMs.p50Ms} / ${r.queueWaitMs.p95Ms} / ${r.queueWaitMs.maxMs} | ${r.tickWallMs.p95Ms} | ${r.tickWallMs.minuteBudgetHeadroomRatio}x | ${r.tickWallMs.wakesPerSec} | ${r.interactive.baseline.p95Ms} -> ${r.interactive.underLoad.p95Ms} | ${r.runtime.eventLoopLagP95Ms} | ${r.runtime.rssPeakMb} |`,
    );
  }
  return lines.join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const needsPostgres = options.engines.includes("postgres");
  const postgres = needsPostgres ? await startTestPostgres() : undefined;
  let postgresVersion: string | undefined;
  if (postgres) {
    const probeUrl = await postgres.database();
    postgresVersion = await readPostgresVersion(probeUrl);
  }

  try {
    const cpuInfo = cpus();
    const results: ScenarioResult[] = [];
    for (const engine of options.engines) {
      for (const people of options.peopleList) {
        if (!options.quiet) {
          process.stderr.write(`[wake-capacity] Running engine=${engine} people=${people} ticks=${options.ticks}...\n`);
        }
        const result = await runScenario(engine, people, options, postgres);
        results.push(result);
        if (!options.quiet) {
          process.stderr.write(
            `[wake-capacity] Done engine=${engine} people=${people}: wakes=${result.wakes.completed}, idleModelCalls=${result.modelCalls.idleModelCalls}, tickP95=${result.tickWallMs.p95Ms}ms, throughput=${result.tickWallMs.wakesPerSec}/s, interactiveP95=${result.interactive.baseline.p95Ms}ms->${result.interactive.underLoad.p95Ms}ms\n`,
          );
        }
      }
    }

    const report: BenchmarkReport = {
      timestamp: new Date().toISOString(),
      environment: {
        os: platform(),
        arch: arch(),
        cpuModel: cpuInfo[0]?.model ?? "unknown",
        cpuCores: cpuInfo.length,
        totalMemoryGb: round(totalmem() / (1024 ** 3), 1),
        nodeVersion: process.version,
        ...(postgresVersion ? { postgresVersion } : {}),
      },
      results,
    };

    if (options.jsonOut === "-") {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (options.jsonOut) {
      writeFileSync(options.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      if (!options.quiet) process.stdout.write(`${formatMarkdown(report)}\n`);
    } else {
      process.stdout.write(`${formatMarkdown(report)}\n\n${JSON.stringify(report, null, 2)}\n`);
    }
  } finally {
    await postgres?.stop();
  }
}

await main();
