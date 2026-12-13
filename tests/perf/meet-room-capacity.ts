/** The manual room must fit both the selected tracks and their cross-worker pipes at the normal service limit. */
export function roomCapacity(people: number, profile: string) {
  const twoPublishers = profile === "two-cameras" || profile === "mixed" || profile === "allocation";
  const receivers = twoPublishers ? people : people - 1;
  const directConsumers = profile === "allocation" ? 4 * (people - 1)
    : twoPublishers ? 3 * (people - 2) + 4 : receivers * (profile === "camera" ? 2 : 1);
  // Keep the established profiles. Larger rooms leave space for shared pipes and partially filled batches.
  const baseline = twoPublishers ? 4 : Math.min(2, people - 1);
  const workerCount = people <= 500 && profile !== "allocation" ? baseline : Math.max(baseline, Math.ceil(directConsumers / 480));
  // In a small rehearsal leave at least one receiving transport for each of the other workers.
  return { workerCount, singleRouterReceivers: Math.min(16, receivers - workerCount + 1), directConsumers };
}

/** The publishers each have their own page. The remaining people take turns across the selected receiver browsers. */
export function receiverLayout(people: number, publishers: number, browsers: number, explicitCounts?: string) {
  const audience = people - publishers;
  const counts = explicitCounts === undefined
    ? Array.from({ length: browsers }, (_, host) => Math.ceil((audience - host) / browsers))
    : explicitCounts.split(",").map(value => /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN);
  if (counts.length !== browsers || counts.some(count => !Number.isSafeInteger(count) || count < 1) || counts.reduce((sum, count) => sum + count, 0) !== audience)
    throw new Error("Receiver counts must give each browser a positive number of audience members and cover the whole audience.");

  // The publisher browser is marked -1 throughout the media receipts.
  const browserByPage = Array.from({ length: publishers }, () => -1);
  const pageByPerson = Array.from({ length: publishers }, (_, person) => person);
  const currentPages: number[] = [];
  const mostSeats = Math.max(...counts);
  for (let seat = 0; seat < mostSeats; seat++) {
    for (let host = 0; host < browsers; host++) {
      if (seat >= counts[host]) continue;
      if (seat % 32 === 0) {
        currentPages[host] = browserByPage.length;
        browserByPage.push(host);
      }
      pageByPerson.push(currentPages[host]);
    }
  }
  return { browserByPage, pageByPerson, counts };
}
