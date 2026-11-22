import { memorySubscriptions } from "./repository.ts";
import { subscriptionRepositoryContract } from "./testing.ts";

subscriptionRepositoryContract("memory", () => memorySubscriptions());
