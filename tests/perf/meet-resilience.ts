import { writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import type { sample, stageStats } from "./meet-room-device.ts";
import { cpuTime, idleFraction, processCores, processSnapshot, workers } from "./meet-workers.ts";
import { addFreezes, publisherWindow, receiverWindow, videoDelta } from "./meet-video-sample.ts";

type Seats = Awaited<ReturnType<typeof sample>>;
interface Drill {
  sample(): Promise<Seats>;
  encoders: typeof stageStats;
  change(person: number, enabled: boolean): Promise<void>;
  navigate(page: number): Promise<{ viewMs: number; readersMs: number; narrationMs?: number } | void>;
  disconnected(): number;
  resilience: boolean;
  steadySeconds: number;
  report?: string;
}
interface Fault {
  receiver: number;
  priorHeight: number;
  priorHolds: number;
  started: number;
  low?: number;
  held?: number;
  released?: number;
  hdMs?: number;
  galleryMs?: number;
}

export function seatBudget() {
  return { rates: [] as number[], heights: [] as number[], freezes: 0, freezeMs: 0, holds: 0, transitions: 0,
    longestHoldMs: 0, heldSince: 0, interruptions: 0, thumbnailStalls: 0, thumbnailFreezes: 0, audioStalls: 0, screenStalls: 0,
    screenFreezes: 0, missing: 0, toneWindows: 0, slow: 0 };
}
type Budget = ReturnType<typeof seatBudget>;

export function observeSeat(budget: Budget, first: Seats[number], last: Seats[number], elapsed: number) {
  const a = first.camera!, b = last.camera!;
  const delta = videoDelta(a, b);
  const fps = delta.continuous && delta.sampleMs > 0 ? 1000 * delta.frames! / delta.sampleMs : 0;
  const freezes = addFreezes(0, delta.continuous, a.freezes, b.freezes);
  const duration = b.freezeSeconds - a.freezeSeconds;
  if (freezes === null || (freezes && !(duration > 0))) budget.missing++;
  budget.freezes += freezes ?? 0;
  if (duration > 0) budget.freezeMs += duration * 1000;
  budget.rates.push(fps);
  budget.heights.push(b.height);
  if (!fps || !b.playing) budget.interruptions++;
  if (fps < 20 || b.height < 720) budget.slow++;
  if (last.twoTones) budget.toneWindows++;
  if (last.paused) budget.holds++;
  if (last.paused !== last.nextPaused) budget.transitions++;
  if (last.nextPaused && !budget.heldSince) budget.heldSince = elapsed;
  if (budget.heldSince) budget.longestHoldMs = Math.max(budget.longestHoldMs, elapsed - budget.heldSince);
  if (!last.nextPaused) budget.heldSince = 0;
  if (!last.audioSeries || first.audioSeries !== last.audioSeries || !(last.packets > first.packets && last.samples > first.samples)) budget.audioStalls++;
  const tiles = last.tiles ?? [];
  if (tiles.length !== 11 || tiles.filter(tile => tile.kind === "audio").length !== 3) budget.missing++;
  for (const tile of tiles) {
    const start = first.tiles?.find(row => row.id === tile.id);
    if (!start) { budget.missing++; continue; }
    const same = tile.series && start.series === tile.series;
    const fresh = same && tile.packets > start.packets && tile.decoded > start.decoded;
    if (tile.kind === "audio") {
      if (!fresh) budget.audioStalls++;
    } else if (!start.paused && !tile.paused) {
      if (!fresh) budget.thumbnailStalls++;
      const frozen = addFreezes(0, !!same, start.freezes, tile.freezes);
      if (frozen === null) budget.missing++;
      else budget.thumbnailFreezes += frozen;
    }
  }
  if (last.person !== 0) {
    if (!last.screen || !first.screen) budget.missing++;
    else {
      const screen = videoDelta(first.screen, last.screen);
      if (!screen.frames || !last.screen.playing || !(Number(last.screen.presented) > Number(first.screen.presented))) budget.screenStalls++;
      const frozen = addFreezes(0, screen.continuous, first.screen.freezes, last.screen.freezes);
      if (frozen === null) budget.missing++;
      else budget.screenFreezes += frozen;
    }
  }
  return { fps, height: b.height, fresh: !!delta.frames };
}

export function summarizeSeat(budget: Budget) {
  const { rates, heights, heldSince, ...counters } = budget;
  const p05 = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.ceil(values.length * 0.05) - 1];
  return { ...counters, windows: rates.length, p05Height: p05(heights), p05Fps: p05(rates),
    freezeMs: Math.round(counters.freezeMs), stillHeld: !!heldSince };
}

export function assessSeat(row: ReturnType<typeof summarizeSeat>) {
  const failures = [];
  if (row.missing || !row.windows) failures.push("missing_counters");
  if (row.audioStalls || row.toneWindows < row.windows * 0.95) failures.push("audio");
  if (row.screenStalls || row.screenFreezes) failures.push("screen");
  if (row.p05Height < 720 || row.p05Fps < 20 || row.slow >= Math.ceil(row.windows * 0.05)) failures.push("quality");
  if (row.interruptions || row.freezes > Math.ceil(row.windows / 300) || row.freezeMs > 1000) failures.push("primary");
  if (row.holds >= Math.ceil(row.windows * 0.05) || row.stillHeld || row.thumbnailStalls ||
      row.thumbnailFreezes > Math.ceil(row.windows / 300)) failures.push("gallery");
  return failures;
}

/** A slow slide or speech must not postpone media samples or prolong the injected outage. */
export function drillClocks(drill: Pick<Drill, "navigate" | "change">, now: () => number, sleep: (ms: number) => Promise<void> = wait) {
  const slides: { at: number; ms: number; ok: boolean; viewMs?: number; readersMs?: number; narrationMs?: number }[] = [];
  const failures = new Set<string>();
  let pending: Promise<void> | undefined, release: Promise<void> | undefined;
  return {
    slides, failures,
    navigate() {
      // No overlapping writes to the same presentation. A missed deadline still fails the drill.
      if (pending) { failures.add("document"); return; }
      const at = now();
      pending = drill.navigate(slides.length + 1).then(timing => {
        const ms = now() - at;
        slides.push({ at, ms, ok: true, ...timing });
        if (ms > 5000) failures.add("document");
      }, () => {
        slides.push({ at, ms: now() - at, ok: false });
        failures.add("document");
      }).finally(() => { pending = undefined; });
    },
    restore(fault: Fault) {
      release = sleep(3500).then(async () => {
        await drill.change(fault.receiver + 1, true);
        fault.released = now();
      }).catch(() => { failures.add("recovery"); });
    },
    async finish() {
      await Promise.all([pending, release]);
    },
  };
}

export async function measureResilience(drill: Drill) {
  const { sample, encoders, change, steadySeconds, report } = drill;
  const faults: Fault[] = [], budgets = Array.from({ length: 25 }, seatBudget);
  const timeline = [];
  await wait(5000);
  let previous = await sample(), sending = await encoders();
  const initial = processSnapshot(), native = workers(), start = performance.now();
  let cpu = cpuTime(), nextFault = 8000, nextSlide = 0;
  const now = () => Math.round(performance.now() - start);
  const clocks = drillClocks(drill, now);
  const { slides, failures } = clocks;
  // Keep sampling after any quality failure. Tick against elapsed time so collecting
  // 25 sets of native stats does not add another full polling delay every second.
  for (let i = 1; i <= steadySeconds || now() < steadySeconds * 1000; i++) {
    await wait(Math.max(500, i * 1000 - now()));
    let fault = faults.at(-1);
    if (now() >= nextFault && nextFault + 10_000 < steadySeconds * 1000) {
      const receiver = faults.length * 4 % 24;
      await change(receiver + 1, false);
      fault = { receiver, priorHeight: previous[receiver].camera!.height, priorHolds: previous[receiver].nextPaused ?? 0, started: now() };
      faults.push(fault);
      clocks.restore(fault);
      nextFault += 300_000;
      nextSlide = now();
    }
    if (now() >= nextSlide) {
      nextSlide = now() + 30_000;
      clocks.navigate();
    }
    const [current, publishers] = await Promise.all([sample(), encoders()]);
    const elapsed = now();
    if (current.length !== 25 || publishers.length !== 25) failures.add("attendance");
    const host = cpuTime();
    const observations = current.map((row, index) => {
      if (row.person !== index || row.connection !== "connected") failures.add("transport");
      const observation = observeSeat(budgets[index], previous[index], row, elapsed);
      if (fault && index === fault.receiver) {
        if (!fault.released) {
          if (observation.fresh && observation.height < 720) fault.low ??= elapsed;
          if (row.nextPaused) fault.held ??= elapsed;
        } else if (observation.fresh && observation.height >= 720) {
          fault.hdMs ??= elapsed - fault.released;
          if (!row.nextPaused) fault.galleryMs ??= elapsed - fault.released;
        }
      }
      return observation;
    });
    const sum = (key: "audioStalls" | "screenStalls" | "screenFreezes" | "freezes" | "thumbnailStalls") =>
      budgets.reduce((total, row) => total + row[key], 0);
    const point = { window: i, elapsed, hostIdlePercent: Math.round(100 * idleFraction(cpu, host)),
      ...publisherWindow(sending, publishers), ...receiverWindow(previous.map(row => row.camera!), current.map(row => row.camera!)),
      hd20: observations.filter(row => row.height >= 720 && row.fps >= 20).length,
      screenDecoded: current.reduce((total, row) => total + (row.screen?.frames ?? 0), 0),
      screenPresented: current.reduce((total, row) => total + (row.screen?.presented ?? 0), 0),
      desktopDraws: publishers[0].desktop?.draws, maxDesktopGapMs: publishers[0].desktop?.maxGapMs,
      screenFreezes: sum("screenFreezes"),
      trials: publishers.reduce((count, sender) => count + sender.trials, 0),
      reduced: publishers.filter(sender => sender.budget === 1).length, economy: publishers.filter(sender => sender.budget === 2).length,
      paused: current.reduce((total, row) => total + (row.nextPaused ?? 0), 0),
      audioStalls: sum("audioStalls"), screenStalls: sum("screenStalls"), freezes: sum("freezes"),
      thumbnailStalls: sum("thumbnailStalls"), slides: slides.length, disconnected: drill.disconnected() };
    timeline.push(point);
    if (report && (i === 1 || i % 10 === 0)) await writeFile(report + ".progress.json", JSON.stringify({ ...point, faults }) + "\n");
    previous = current;
    sending = publishers;
    cpu = host;
  }
  const steadyMs = now(), hostCores = processCores(initial, processSnapshot());
  const end = workers();
  const workerCpu = native.map(row => Math.round(100000 * (end.find(worker => worker.pid === row.pid)!.seconds - row.seconds) / steadyMs));
  await clocks.finish();
  const seats = budgets.map(summarizeSeat);
  for (const seat of seats) for (const failure of assessSeat(seat)) failures.add(failure);
  if (!faults.length || faults.some(row => !row.low || !row.held || !row.released ||
      !row.hdMs || row.hdMs > 5000 || !row.galleryMs || row.galleryMs > 5000)) failures.add("recovery");
  if (drill.disconnected()) failures.add("disconnect");
  if (drill.resilience && (steadyMs < 1_800_000 || timeline.length < 1800 || faults.length < 6 || slides.length < 60)) failures.add("coverage");
  return { resilience: drill.resilience, steadyMs, steadySeconds, hostCores, workerCpu, faults, slides, seats, timeline,
    failures: [...failures] };
}
