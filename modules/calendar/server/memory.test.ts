import { memoryCalendar } from "./memory.ts";
import { calendarRepositoryContract } from "./testing.ts";

calendarRepositoryContract("memory", () => memoryCalendar());
