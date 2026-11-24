import { memoryRegions } from "./memory.ts";
import { regionRepositoryContract } from "./testing.ts";

regionRepositoryContract("memory", memoryRegions);
