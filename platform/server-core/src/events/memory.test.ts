import { memoryOutbox } from "./repository.ts";
import { outboxContract } from "./testing.ts";

outboxContract("memory", () => memoryOutbox());
