import { meetRepositoryContract } from "@open-workspace/meet-server/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteMeet } from "./meet.ts";

meetRepositoryContract("sqlite", () => sqliteMeet(openTestDatabase("workspace-meet-")));
