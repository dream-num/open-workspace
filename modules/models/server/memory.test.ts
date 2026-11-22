import { memoryModels } from "./memory.ts";
import { modelsRepositoryContract } from "./testing.ts";

modelsRepositoryContract("memory", () => memoryModels());
