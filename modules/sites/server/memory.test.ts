import { memorySites } from "./memory.ts";
import { sitesRepositoryContract } from "./testing.ts";

sitesRepositoryContract("memory", () => memorySites());
