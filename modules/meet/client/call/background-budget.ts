// Measure the whole round trip, including transfer and scheduling. Never queue frames for a busy worker.
export function backgroundBudget(cores: number) {
  const minimum = cores <= 4 ? 1 : 0;
  let level = minimum, slow = 0, fast = 0;
  const rates = [
    { masks: 15, frames: 30, width: 1280 },
    { masks: 10, frames: 25, width: 960 },
    { masks: 6, frames: 15, width: 640 },
  ];
  return {
    current: () => rates[level],
    observe(ms: number) {
      const interval = 1000 / rates[level].masks;
      slow = ms > interval ? slow + 1 : 0;
      fast = ms < interval * 0.45 ? fast + 1 : 0;
      if (slow >= 3 && level < rates.length - 1) level++;
      else if (fast >= 30 && level > minimum) level--;
      else return;
      fast = slow = 0;
      return rates[level];
    },
  };
}
