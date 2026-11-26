import { clusterRepositoryContract } from "@open-workspace/server-core/cluster/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteCluster } from "./cluster.ts";

/* The cluster in SQLite keeps the contract its memory store keeps. */

clusterRepositoryContract("sqlite", () => sqliteCluster(openTestDatabase("workspace-cluster-")));
