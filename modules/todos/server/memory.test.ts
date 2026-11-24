import { memoryTodos } from "./memory.ts";
import { todoRepositoryContract } from "./testing.ts";

todoRepositoryContract("memory", memoryTodos);
