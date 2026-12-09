import type { ProductFeedbackCategory, ProductFeedbackIssue } from "@open-workspace/core/product-feedback";
import { token } from "./module.ts";

/*
 * Product Feedback Repository Port (BP82; RD.3, RDY-BP-003).
 */

export interface ProductFeedbackListFilter {
  reporterUserId?: string;
  category?: ProductFeedbackCategory;
  limit?: number;
}

export interface ProductFeedbackRepository {
  atomically<T>(work: (store: ProductFeedbackRepository) => Promise<T>): Promise<T>;
  create(workspace: string, issue: ProductFeedbackIssue): Promise<ProductFeedbackIssue>;
  get(workspace: string, id: string): Promise<ProductFeedbackIssue | undefined>;
  list(workspace: string, filter?: ProductFeedbackListFilter): Promise<ProductFeedbackIssue[]>;
}

export const PRODUCT_FEEDBACK_REPOSITORY = token<ProductFeedbackRepository>(
  "admin.productFeedback.repository",
  "storage for workspace product feedback issues",
);
