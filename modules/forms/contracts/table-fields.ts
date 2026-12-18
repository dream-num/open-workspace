import type { FormQuestionType } from "./types.ts";

export interface FormTableField {
  id: string;
  name: string;
  type: string;
  options?: string[];
}

export interface FormTableSchema {
  name: string;
  tables: { id: string; name: string }[];
  tableId: string;
  tableName: string;
  fields: FormTableField[];
}

/** Only offer fields the response writer can fill without converting the column. */
export function questionTypesForField(field: Pick<FormTableField, "type" | "options">): FormQuestionType[] {
  switch (field.type) {
    case "text": return ["short_answer", "paragraph"];
    case "singleSelect": return field.options?.length ? ["multiple_choice", "dropdown"] : [];
    case "multiSelect": return field.options?.length ? ["checkboxes"] : [];
    case "number":
    case "date":
    case "currency":
    case "rating":
    case "email":
    case "phone":
      return [field.type];
    default:
      return [];
  }
}
