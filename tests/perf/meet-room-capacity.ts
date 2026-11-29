/** The manual room must fit both the selected tracks and their cross-worker pipes at the normal service limit. */
export function roomCapacity(people: number, profile: string) {
  const twoCameras = profile === "two-cameras";
  const workerCount = twoCameras ? 4 : 2;
  const receivers = twoCameras ? people : people - 1;
  const directConsumers = twoCameras ? 3 * (people - 2) + 4 : receivers * (profile === "camera" ? 2 : 1);
  // In a small rehearsal leave at least one receiving transport for each of the other workers.
  return { workerCount, singleRouterReceivers: Math.min(16, receivers - workerCount + 1), directConsumers };
}
