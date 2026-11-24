import { clusterRepositoryContract } from "./testing.ts";
import { memoryCluster } from "./repository.ts";

/* The cluster's store in memory keeps the contract both databases keep (platform/database). */
clusterRepositoryContract("memory", () => memoryCluster());
