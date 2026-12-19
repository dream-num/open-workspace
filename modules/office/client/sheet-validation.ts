import { DataValidationRenderMode, DataValidationType, LocaleService, type Injector } from "@univerjs/core";

export interface SheetValidationRuleInput {
  type: DataValidationType;
  operator: undefined;
  formula1: string | undefined;
  formula2: string | undefined;
  renderMode?: DataValidationRenderMode;
}

/**
 * Builds the exact rule payload Univer's own `quickCheckboxMenuFactory` passes to
 * `data-validation.command.insert-quick-rule`. Clearing `operator`, `formula1` and `formula2`
 * explicitly is required because Univer's `createRule` spreads `createDefaultNewRule`
 * (`DECIMAL`, `EQUAL`, `formula1: "100"`) underneath the caller's rule object.
 */
export function checkboxValidationRule(): SheetValidationRuleInput {
  return {
    type: DataValidationType.CHECKBOX,
    operator: undefined,
    formula1: undefined,
    formula2: undefined,
  };
}

/**
 * Builds the exact rule payload Univer's own `quickDropdownMenuFactory` passes to
 * `data-validation.command.addRuleAndOpen`, matching Google Sheets' Insert › Dropdown
 * (pre-seeded with localized Option 1 / Option 2 chips and `operator` cleared so selected
 * items pass `BaseDataValidator.validator`).
 */
export function dropdownValidationRule(option1: string, option2: string): SheetValidationRuleInput {
  const clean = (value: string, fallback: string) => (value.trim() || fallback).replace(/,/g, " ");
  return {
    type: DataValidationType.LIST,
    operator: undefined,
    formula1: `${clean(option1, "Option 1")},${clean(option2, "Option 2")}`,
    formula2: "",
    renderMode: DataValidationRenderMode.CUSTOM,
  };
}

/** Resolves localized default dropdown options from Univer's active `LocaleService`. */
export function defaultDropdownValidationRule(injector: Injector): SheetValidationRuleInput {
  try {
    const locale = injector.get(LocaleService);
    const opt1 = locale.t("sheets-data-validation-ui.ribbon.presets.option1");
    const opt2 = locale.t("sheets-data-validation-ui.ribbon.presets.option2");
    return dropdownValidationRule(
      opt1 && !opt1.startsWith("sheets-data-validation-ui.") ? opt1 : "Option 1",
      opt2 && !opt2.startsWith("sheets-data-validation-ui.") ? opt2 : "Option 2",
    );
  } catch {
    return dropdownValidationRule("Option 1", "Option 2");
  }
}
