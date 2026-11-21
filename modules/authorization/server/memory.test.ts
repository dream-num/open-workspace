import { memoryAccess } from "./memory.ts";
import { accessRepositoryContract } from "./testing.ts";

accessRepositoryContract("memory", () => memoryAccess());
