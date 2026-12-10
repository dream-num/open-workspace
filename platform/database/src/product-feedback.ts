import {
  isProductFeedbackCategory,
  type ProductFeedbackClientInfo,
  type ProductFeedbackIssue,
  type ProductFeedbackScreenshotMime,
} from "@open-workspace/core/product-feedback";
import type { ProductFeedbackRepository } from "@open-workspace/server-core/product-feedback";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP82: Product Feedback Issues (migration 825).
 *
 * Strictly additive paired SQLite & PostgreSQL migration and repository implementation:
 *   - 825: `product_feedback_issues` storing workspace-isolated feedback issues with optional
 *     edited screenshots and zero unintended personal data (`reporter_user_id` is NULL unless
 *     the member explicitly opts in).
 *
 * Carries `ON DELETE CASCADE` from `workspaces (id)`.
 */

const migration825 = (big: string) => `
  CREATE TABLE product_feedback_issues (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    category TEXT NOT NULL CHECK (category IN ('bug', 'suggestion', 'usability', 'other')),
    labels_json TEXT NOT NULL,
    summary TEXT NOT NULL,
    description TEXT NOT NULL,
    page_path TEXT NOT NULL,
    has_screenshot INTEGER NOT NULL CHECK (has_screenshot IN (0, 1)),
    screenshot_data_url TEXT,
    screenshot_mime TEXT,
    screenshot_edited INTEGER NOT NULL CHECK (screenshot_edited IN (0, 1)),
    reporter_included INTEGER NOT NULL CHECK (reporter_included IN (0, 1)),
    reporter_user_id TEXT,
    reporter_name TEXT,
    client_info_json TEXT,
    external_issue_url TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX product_feedback_issues_workspace_created
    ON product_feedback_issues (workspace_id, created_at DESC);
  CREATE INDEX product_feedback_issues_reporter_created
    ON product_feedback_issues (workspace_id, reporter_user_id, created_at DESC);
`;

export const productFeedbackMigrations: Migration[] = [
  {
    id: 825,
    name: "product_feedback_issues",
    sqlite: migration825("INTEGER"),
    postgres: migration825("BIGINT"),
  },
];

export const productFeedbackTables = ["product_feedback_issues"] as const;

interface FeedbackRow {
  id: string;
  workspace_id: string;
  category: string;
  labels_json: string;
  summary: string;
  description: string;
  page_path: string;
  has_screenshot: number | boolean;
  screenshot_data_url: string | null;
  screenshot_mime: string | null;
  screenshot_edited: number | boolean;
  reporter_included: number | boolean;
  reporter_user_id: string | null;
  reporter_name: string | null;
  client_info_json: string | null;
  external_issue_url: string | null;
  created_at: number | string;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapRow(row: FeedbackRow): ProductFeedbackIssue {
  const category = isProductFeedbackCategory(row.category) ? row.category : "other";
  const labels = parseJson<string[]>(row.labels_json, ["feedback", category]);
  const clientInfo = parseJson<ProductFeedbackClientInfo | undefined>(row.client_info_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    category,
    labels,
    summary: row.summary,
    description: row.description,
    pagePath: row.page_path,
    hasScreenshot: Boolean(Number(row.has_screenshot)),
    ...(row.screenshot_data_url ? { screenshotDataUrl: row.screenshot_data_url } : {}),
    ...(row.screenshot_mime ? { screenshotMime: row.screenshot_mime as ProductFeedbackScreenshotMime } : {}),
    screenshotEdited: Boolean(Number(row.screenshot_edited)),
    reporterIncluded: Boolean(Number(row.reporter_included)),
    reporterUserId: row.reporter_user_id ?? null,
    ...(row.reporter_name !== null ? { reporterName: row.reporter_name } : { reporterName: null }),
    ...(clientInfo ? { clientInfo } : {}),
    externalIssueUrl: row.external_issue_url ?? null,
    createdAt: Number(row.created_at),
  };
}

export function sqliteProductFeedback(database: SqliteDatabase): ProductFeedbackRepository {
  const insertStmt = database.prepare(`
    INSERT INTO product_feedback_issues (
      id, workspace_id, category, labels_json, summary, description, page_path,
      has_screenshot, screenshot_data_url, screenshot_mime, screenshot_edited,
      reporter_included, reporter_user_id, reporter_name, client_info_json,
      external_issue_url, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getStmt = database.prepare(`
    SELECT id, workspace_id, category, labels_json, summary, description, page_path,
           has_screenshot, screenshot_data_url, screenshot_mime, screenshot_edited,
           reporter_included, reporter_user_id, reporter_name, client_info_json,
           external_issue_url, created_at
    FROM product_feedback_issues
    WHERE workspace_id = ? AND id = ?
  `);

  return sqliteRepositoryOf<ProductFeedbackRepository>(database, {
    create: (workspace, issue) => {
      insertStmt.run(
        issue.id,
        workspace,
        issue.category,
        JSON.stringify(issue.labels),
        issue.summary,
        issue.description,
        issue.pagePath,
        issue.hasScreenshot ? 1 : 0,
        issue.screenshotDataUrl ?? null,
        issue.screenshotMime ?? null,
        issue.screenshotEdited ? 1 : 0,
        issue.reporterIncluded ? 1 : 0,
        issue.reporterUserId ?? null,
        issue.reporterName ?? null,
        issue.clientInfo ? JSON.stringify(issue.clientInfo) : null,
        issue.externalIssueUrl ?? null,
        issue.createdAt,
      );
      return { ...issue, workspaceId: workspace };
    },
    get: (workspace, id) => {
      const row = getStmt.get(workspace, id) as FeedbackRow | undefined;
      return row ? mapRow(row) : undefined;
    },
    list: (workspace, filter) => {
      const clauses = ["workspace_id = ?"];
      const params: Array<string | number> = [workspace];
      if (filter?.reporterUserId !== undefined) {
        clauses.push("reporter_user_id = ?");
        params.push(filter.reporterUserId);
      }
      if (filter?.category !== undefined) {
        clauses.push("category = ?");
        params.push(filter.category);
      }
      const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
      params.push(limit);
      const rows = database.prepare(`
        SELECT id, workspace_id, category, labels_json, summary, description, page_path,
               has_screenshot, screenshot_data_url, screenshot_mime, screenshot_edited,
               reporter_included, reporter_user_id, reporter_name, client_info_json,
               external_issue_url, created_at
        FROM product_feedback_issues
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(...params) as FeedbackRow[];
      return rows.map(mapRow);
    },
  }, { joins: true });
}

export function postgresProductFeedback(database: PostgresDatabase): ProductFeedbackRepository {
  return pgRepositoryOf<ProductFeedbackRepository>(database, {
    create: async (on, workspace, issue) => {
      await on.query(
        `INSERT INTO product_feedback_issues (
          id, workspace_id, category, labels_json, summary, description, page_path,
          has_screenshot, screenshot_data_url, screenshot_mime, screenshot_edited,
          reporter_included, reporter_user_id, reporter_name, client_info_json,
          external_issue_url, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          issue.id,
          workspace,
          issue.category,
          JSON.stringify(issue.labels),
          issue.summary,
          issue.description,
          issue.pagePath,
          issue.hasScreenshot ? 1 : 0,
          issue.screenshotDataUrl ?? null,
          issue.screenshotMime ?? null,
          issue.screenshotEdited ? 1 : 0,
          issue.reporterIncluded ? 1 : 0,
          issue.reporterUserId ?? null,
          issue.reporterName ?? null,
          issue.clientInfo ? JSON.stringify(issue.clientInfo) : null,
          issue.externalIssueUrl ?? null,
          issue.createdAt,
        ],
      );
      return { ...issue, workspaceId: workspace };
    },
    get: async (on, workspace, id) => {
      const res = await on.query<FeedbackRow>(
        `SELECT id, workspace_id, category, labels_json, summary, description, page_path,
                has_screenshot, screenshot_data_url, screenshot_mime, screenshot_edited,
                reporter_included, reporter_user_id, reporter_name, client_info_json,
                external_issue_url, created_at
         FROM product_feedback_issues
         WHERE workspace_id = $1 AND id = $2`,
        [workspace, id],
      );
      return res.rows[0] ? mapRow(res.rows[0]) : undefined;
    },
    list: async (on, workspace, filter) => {
      const clauses = ["workspace_id = $1"];
      const params: Array<string | number> = [workspace];
      if (filter?.reporterUserId !== undefined) {
        params.push(filter.reporterUserId);
        clauses.push(`reporter_user_id = $${params.length}`);
      }
      if (filter?.category !== undefined) {
        params.push(filter.category);
        clauses.push(`category = $${params.length}`);
      }
      const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
      params.push(limit);
      const res = await on.query<FeedbackRow>(
        `SELECT id, workspace_id, category, labels_json, summary, description, page_path,
                has_screenshot, screenshot_data_url, screenshot_mime, screenshot_edited,
                reporter_included, reporter_user_id, reporter_name, client_info_json,
                external_issue_url, created_at
         FROM product_feedback_issues
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, id COLLATE "C" DESC
         LIMIT $${params.length}`,
        params,
      );
      return res.rows.map(mapRow);
    },
  }, { joins: true });
}
