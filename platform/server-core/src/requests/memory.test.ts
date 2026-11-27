import { memoryRequests } from "./memory.ts";
import { requestRepositoryContract } from "./testing.ts";

requestRepositoryContract("memory", memoryRequests);
