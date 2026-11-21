import { memoryTasks } from "./memory.ts";
import { taskRepositoryContract } from "./testing.ts";

taskRepositoryContract("memory", () => memoryTasks());
