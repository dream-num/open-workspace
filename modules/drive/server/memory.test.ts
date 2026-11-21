import { memoryFiles } from "./memory.ts";
import { filesRepositoryContract } from "./testing.ts";

filesRepositoryContract("memory", () => memoryFiles());
