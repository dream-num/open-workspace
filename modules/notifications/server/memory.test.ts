import { memoryNotifications } from "./memory.ts";
import { notificationsRepositoryContract } from "./testing.ts";

notificationsRepositoryContract("memory", () => memoryNotifications());
